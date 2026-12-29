//! The main loop, and how frames start and end.

use crate::code::DELEGATION_PREFIX;
use crate::frame::{Exit, Frame, Purpose, Step};
use crate::gas::{self, Budget, Gas};
use crate::state::State;
use crate::{
    precompiles, words, AccountState, Address, Code, Environment, Hash, Host, Log, Message,
    Outcome, Output, Refusal, Rules, U256,
};
use alloc::rc::Rc;
use alloc::vec::Vec;

/// `keccak256("Transfer(address,address,uint256)")`
const TRANSFER: Hash = [
    0xdd, 0xf2, 0x52, 0xad, 0x1b, 0xe2, 0xc8, 0x9b, 0x69, 0xc2, 0xb0, 0x68, 0xfc, 0x37, 0x8d, 0xaa,
    0x95, 0x2b, 0xa7, 0xf1, 0x63, 0xc4, 0xa1, 0x16, 0x28, 0xf5, 0x5a, 0x4d, 0xf5, 0x23, 0xb3, 0xef,
];

/// EIP-7708: the address that logs movements of ether.
const SYSTEM_ADDRESS: Address = [
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
    0xff, 0xff, 0xff, 0xfe,
];

/// Runs one message.
pub struct Evm<H: Host> {
    pub(crate) host: H,
    pub(crate) environment: Environment,
    pub(crate) origin: Address,
    pub(crate) gas_price: U256,
    pub(crate) blob_hashes: Vec<Hash>,
    pub(crate) state: State,
    pub(crate) frame: Frame,
    /// Frames that wait for a call to return, outermost first.
    pub(crate) callers: Vec<Frame>,
    /// Finished frames, whose buffers the next ones use.
    finished: Vec<Frame>,
    pub(crate) output: Vec<u8>,
    refusal: Option<Refusal<H::Error>>,
}

/// How a new frame begins.
pub(crate) struct Entry {
    pub code: Rc<Code>,
    /// Set if the called address is a precompile, which has no code.
    pub precompile: Option<u16>,
    pub account: usize,
    pub caller: Address,
    pub value: U256,
    /// Who sends `value`, if it moves at all.
    pub payer: Option<usize>,
    pub gas: Gas,
    pub is_static: bool,
    pub purpose: Purpose,
}

impl<H: Host> Evm<H> {
    pub fn new(host: H, environment: Environment) -> Self {
        Evm {
            host,
            environment,
            origin: [0; 20],
            gas_price: U256::ZERO,
            blob_hashes: Vec::new(),
            state: State::new(),
            frame: Frame::default(),
            callers: Vec::new(),
            finished: Vec::new(),
            output: Vec::new(),
            refusal: None,
        }
    }

    pub fn host(&self) -> &H {
        &self.host
    }

    /// Every account the message has touched, in its final state.
    pub fn accounts(&self) -> &[AccountState] {
        &self.state.accounts.entries
    }

    /// Final and original values of the slots of one of [`Self::accounts`].
    pub fn slots(&self, account: usize) -> impl Iterator<Item = (U256, U256, U256)> + '_ {
        let slots = self.state.slots.entries.iter();
        slots
            .filter(move |slot| slot.account as usize == account && slot.loaded)
            .map(|slot| (slot.key, slot.original, slot.value))
    }

    /// Empty unless [`Host::TRANSACTIONS`] is set.
    pub fn logs(&self) -> &[Log] {
        &self.state.logs
    }

    /// Runs a message. The machine cannot be used for another one.
    pub fn run(&mut self, message: Message) -> Result<Output, Refusal<H::Error>> {
        let Some(budget) = Budget::new(self.environment.rules, &message) else {
            return Ok(Output {
                outcome: Outcome::Halted,
                data: Vec::new(),
                gas_used: message.gas,
            });
        };
        self.origin = message.from;
        self.gas_price = message.gas_price;
        let start = self.state.checkpoint();
        let mut gas = budget.execution.clone();
        let entry = match self.prepare(message, &mut gas) {
            Ok(entry) => entry,
            Err(Exit::Refuse) => return Err(self.refusal()),
            Err(_) => {
                self.state.revert(&start);
                return Ok(Output {
                    outcome: Outcome::Halted,
                    data: Vec::new(),
                    gas_used: budget.used_by_halt(),
                });
            }
        };
        let exit = self.enter(entry);
        let outcome = self.execute(exit)?;
        Ok(Output {
            outcome,
            data: core::mem::take(&mut self.output),
            gas_used: budget.used(&self.frame.gas, self.state.refund),
        })
    }

    /// Everything that happens before the first instruction.
    fn prepare(&mut self, message: Message, gas: &mut Gas) -> Result<Entry, Exit> {
        let rules = self.environment.rules;
        let sender = self.state.account(&message.from);
        self.state.accounts.entries[sender].sends = true;
        self.state.warm(sender);
        let fee_recipient = self.state.account(&self.environment.fee_recipient);
        self.state.warm(fee_recipient);
        if H::TRANSACTIONS {
            self.load(sender)?;
            self.blob_hashes = message.blob_hashes.clone();
            for (address, slots) in &message.access_list {
                let account = self.state.account(address);
                self.state.warm(account);
                for slot in slots {
                    let slot = self.state.slot(account, &words::from_bytes(slot));
                    self.state.warm_slot(slot);
                }
            }
            self.authorize(&message, gas)?;
        }

        let Some(to) = message.to else {
            self.load(sender)?;
            let nonce = self.state.accounts.entries[sender].account.nonce - 1;
            let address = self.create_address(&message.from, nonce);
            let account = self.state.account(&address);
            self.state.warm(account);
            self.load(account)?;
            if !self.can_create(account) {
                return Err(Exit::Halt);
            }
            if rules == Rules::Amsterdam && self.state.accounts.entries[account].is_empty() {
                gas.charge_state(gas::state::NEW_ACCOUNT)?;
            }
            return Ok(Entry {
                code: Rc::new(Code::new(message.data)),
                precompile: None,
                account,
                caller: message.from,
                value: message.value,
                payer: Some(sender),
                gas: gas.clone(),
                is_static: false,
                purpose: Purpose::Create {
                    pays_new_account: false,
                },
            });
        };

        let account = self.state.account(&to);
        self.state.warm(account);
        if !message.value.is_zero() {
            self.load(account)?;
            self.load(sender)?;
            if rules == Rules::Amsterdam && self.state.accounts.entries[account].is_empty() {
                gas.charge_state(gas::state::NEW_ACCOUNT)?;
            }
        }
        let mut code = self.load_code(account)?;
        let mut precompile = precompiles::id(&to);
        if let Some(delegate) = code.delegate() {
            let delegate = self.state.account(&delegate);
            let was_cold = self.state.warm(delegate);
            if rules == Rules::Amsterdam {
                gas.charge(self.account_access(was_cold))?;
            }
            code = self.load_code(delegate)?;
            precompile = None;
        }
        self.frame.input = message.data;
        Ok(Entry {
            code,
            precompile,
            account,
            caller: message.from,
            value: message.value,
            payer: Some(sender),
            gas: gas.clone(),
            is_static: false,
            purpose: Purpose::Nothing,
        })
    }

    /// EIP-7702: gives accounts the code their owners signed for.
    fn authorize(&mut self, message: &Message, gas: &mut Gas) -> Step {
        let rules = self.environment.rules;
        // Accounts whose first write is already paid for, and those that already had or got a
        // delegation.
        let mut written = Vec::from([message.from]);
        if !message.value.is_zero() {
            written.extend(message.to);
        }
        let mut delegated = Vec::new();
        for authorization in &message.authorizations {
            let Some(authority) = authorization.authority else {
                continue;
            };
            if authorization.nonce == u64::MAX {
                continue;
            }
            let account = self.state.account(&authority);
            self.state.warm(account);
            self.load(account)?;
            let code = self.load_code(account)?;
            let state = &self.state.accounts.entries[account].account;
            let has_code = !code.bytes().is_empty() && code.delegate().is_none();
            if has_code || state.nonce != authorization.nonce {
                continue;
            }
            let is_new = self.state.accounts.entries[account].is_empty();
            let clears = authorization.delegate == [0; 20];
            match rules {
                Rules::Osaka if is_new => {}
                Rules::Osaka => self.state.refund += 12_500,
                Rules::Amsterdam => {
                    if is_new {
                        gas.charge_state(gas::state::NEW_ACCOUNT)?;
                    }
                    if !written.contains(&authority) {
                        gas.charge(gas::ACCOUNT_WRITE)?;
                        written.push(authority);
                    }
                    if code.delegate().is_some() && !delegated.contains(&authority) {
                        delegated.push(authority);
                    }
                    if !clears && !delegated.contains(&authority) {
                        gas.charge_state(gas::state::DELEGATION)?;
                        delegated.push(authority);
                    }
                }
            }
            let mut code = Vec::new();
            if !clears {
                code.extend_from_slice(&DELEGATION_PREFIX);
                code.extend_from_slice(&authorization.delegate);
            }
            let hash = self.host.keccak256(&code);
            self.state.set_code(account, hash, Rc::new(Code::new(code)));
            self.state.increment_nonce(account);
        }
        // The delegations stay even if the call fails, and so does what they cost.
        *gas = Gas::new(gas.left, gas.reservoir);
        Ok(())
    }

    /// Runs until the outermost frame ends.
    fn execute(&mut self, mut step: Step) -> Result<Outcome, Refusal<H::Error>> {
        loop {
            if let Err(exit) = step {
                if exit == Exit::Refuse {
                    return Err(self.refusal());
                }
                if let Some(outcome) = self.leave(exit) {
                    return Ok(outcome);
                }
            }
            step = self.advance();
        }
    }

    /// Runs instructions of the current frame until one ends it. Calls change the current frame.
    fn advance(&mut self) -> Step {
        loop {
            let frame = &mut self.frame;
            let instruction = &Self::INSTRUCTIONS[frame.code.padded()[frame.position] as usize];
            frame.position += 1;
            frame.gas.charge(instruction.gas)?;
            (instruction.run)(self)?;
        }
    }

    /// Starts a frame. Fails with the frame's own exit if there is nothing to run, so the caller
    /// must treat an error like that of an instruction of the new frame.
    pub(crate) fn enter(&mut self, entry: Entry) -> Step {
        self.frame.checkpoint = self.state.checkpoint();
        if let Purpose::Create { .. } = entry.purpose {
            self.state.create(entry.account);
        }
        let address = self.state.accounts.entries[entry.account].address;
        if let (Some(payer), false) = (entry.payer, entry.value.is_zero()) {
            if payer != entry.account {
                self.state.transfer(payer, entry.account, entry.value);
                self.log_transfer(&entry.caller, &address, &entry.value);
            }
        }
        let frame = &mut self.frame;
        frame.gas = entry.gas;
        frame.code = entry.code;
        frame.account = entry.account;
        frame.address = address;
        frame.caller = entry.caller;
        frame.value = entry.value;
        frame.is_static = entry.is_static;
        frame.purpose = entry.purpose;
        match entry.precompile {
            Some(id) => self.run_precompile(id),
            None if self.frame.code.bytes().is_empty() => Err(Exit::Stop),
            None => Ok(()),
        }
    }

    /// Sets the current frame aside for a call, with buffers for the new one.
    pub(crate) fn suspend(&mut self) {
        let next = self.finished.pop().unwrap_or_default();
        self.callers.push(core::mem::replace(&mut self.frame, next));
    }

    fn run_precompile(&mut self, id: u16) -> Step {
        let input = &self.frame.input;
        let price = precompiles::gas(id, input).ok_or(Exit::Halt)?;
        self.frame.gas.charge(price)?;
        self.output = match id {
            precompiles::IDENTITY => input.clone(),
            precompiles::SHA256 => self.host.sha256(input).to_vec(),
            _ => {
                let result = self.host.precompile(id, input);
                self.accept(result)?.ok_or(Exit::Halt)?
            }
        };
        Err(Exit::Return)
    }

    /// Ends the current frame and goes back to its caller. The outermost frame stays, and its
    /// outcome is returned.
    fn leave(&mut self, exit: Exit) -> Option<Outcome> {
        let mut outcome = match exit {
            Exit::Stop | Exit::Return => Outcome::Returned,
            Exit::Revert => Outcome::Reverted,
            Exit::Halt | Exit::Refuse => Outcome::Halted,
        };
        if matches!(exit, Exit::Stop | Exit::Halt) {
            self.output.clear();
        }
        if let (Purpose::Create { .. }, Outcome::Returned) = (self.frame.purpose, outcome) {
            if self.store_new_code().is_err() {
                outcome = Outcome::Halted;
            }
            self.output.clear();
        }
        let frame = &mut self.frame;
        if outcome != Outcome::Returned {
            self.state.revert(&frame.checkpoint);
            frame.gas.roll_back();
        }
        if outcome == Outcome::Halted {
            frame.gas.left = 0;
        }

        let Some(caller) = self.callers.pop() else {
            return Some(outcome);
        };
        let mut done = core::mem::replace(&mut self.frame, caller);
        let frame = &mut self.frame;
        frame.gas.absorb(&done.gas);
        core::mem::swap(&mut frame.returned, &mut self.output);
        let succeeded = outcome == Outcome::Returned;
        let (result, pays_new_account) = match done.purpose {
            Purpose::Nothing => (U256::ZERO, false),
            Purpose::Call {
                output,
                capacity,
                pays_new_account,
            } => {
                let length = capacity.min(frame.returned.len());
                frame.memory[output..output + length].copy_from_slice(&frame.returned[..length]);
                (words::flag(succeeded), pays_new_account)
            }
            Purpose::Create { pays_new_account } if succeeded => {
                (words::from_address(&done.address), pays_new_account)
            }
            Purpose::Create { pays_new_account } => (U256::ZERO, pays_new_account),
        };
        if pays_new_account && !succeeded {
            frame.gas.refund_state(gas::state::NEW_ACCOUNT);
        }
        // The call took at least three words off the stack.
        frame.stack.push(result);
        done.clear();
        self.finished.push(done);
        None
    }

    /// Makes the output of a creation the code of the new account.
    fn store_new_code(&mut self) -> Step {
        let rules = self.environment.rules;
        let length = self.output.len();
        if self.output.first() == Some(&0xef) || length > rules.max_code_size() {
            return Err(Exit::Halt);
        }
        match rules {
            Rules::Osaka => self.frame.gas.charge(200 * length as u64)?,
            Rules::Amsterdam => {
                let hashing = gas::KECCAK_WORD * gas::words(length);
                self.frame.gas.charge(hashing)?;
                let storing = gas::state::BYTE * length as u64;
                self.frame.gas.charge_state(storing)?;
            }
        }
        let hash = self.host.keccak256(&self.output);
        let code = Rc::new(Code::new(self.output.clone()));
        self.state.set_code(self.frame.account, hash, code);
        Ok(())
    }

    pub(crate) fn log_transfer(&mut self, from: &Address, to: &Address, amount: &U256) {
        if H::TRANSACTIONS && self.environment.rules == Rules::Amsterdam && !amount.is_zero() {
            let topic = |address| words::to_bytes(&words::from_address(address));
            self.state.logs.push(Log {
                address: SYSTEM_ADDRESS,
                topics: Vec::from([TRANSFER, topic(from), topic(to)]),
                data: words::to_bytes(amount).to_vec(),
            });
        }
    }

    pub(crate) fn account_access(&self, is_cold: bool) -> u64 {
        if is_cold {
            self.environment.rules.cold_account_access()
        } else {
            gas::WARM_ACCESS
        }
    }

    /// Asks the host for an account, once.
    pub(crate) fn load(&mut self, position: usize) -> Step {
        let entry = &mut self.state.accounts.entries[position];
        if entry.loaded {
            return Ok(());
        }
        let result = self.host.account(&entry.address);
        let mut account = self.accept(result)?;
        let entry = &mut self.state.accounts.entries[position];
        account.nonce += entry.sends as u64;
        entry.account = account;
        entry.loaded = true;
        Ok(())
    }

    /// The account's own code, without following a delegation.
    pub(crate) fn load_code(&mut self, position: usize) -> Result<Rc<Code>, Exit> {
        // Precompiles have none, so there is no need to know more about their accounts.
        if precompiles::id(&self.state.accounts.entries[position].address).is_some() {
            return Ok(Rc::default());
        }
        self.load(position)?;
        let accounts = &self.state.accounts.entries;
        let entry = &accounts[position];
        if let Some(code) = &entry.code {
            return Ok(code.clone());
        }
        let (address, hash) = (entry.address, entry.account.code_hash);
        // Many contracts are copies of each other.
        let twin = accounts
            .iter()
            .find(|other| other.account.code_hash == hash && other.code.is_some())
            .and_then(|other| other.code.clone());
        let code = match twin {
            Some(code) => code,
            None if hash == crate::code::EMPTY_CODE => Rc::default(),
            None => {
                let result = self.host.code(&address, &hash);
                self.accept(result)?
            }
        };
        self.state.accounts.entries[position].code = Some(code.clone());
        Ok(code)
    }

    /// Asks the host for a slot, once.
    pub(crate) fn load_slot(&mut self, position: usize) -> Step {
        let slot = &self.state.slots.entries[position];
        if slot.loaded {
            return Ok(());
        }
        let (account, key) = (slot.account as usize, slot.key);
        self.load(account)?;
        let owner = &self.state.accounts.entries[account];
        let value = if owner.created {
            U256::ZERO
        } else {
            let result = self
                .host
                .storage(&owner.address, &owner.account.storage_root, &key);
            self.accept(result)?
        };
        let slot = &mut self.state.slots.entries[position];
        slot.original = value;
        slot.value = value;
        slot.loaded = true;
        Ok(())
    }

    /// Keeps the host's reason if it has no answer.
    pub(crate) fn accept<T>(&mut self, result: Result<T, H::Error>) -> Result<T, Exit> {
        result.map_err(|error| self.refuse(Refusal::Host(error)))
    }

    pub(crate) fn refuse(&mut self, reason: Refusal<H::Error>) -> Exit {
        self.refusal = Some(reason);
        Exit::Refuse
    }

    fn refusal(&mut self) -> Refusal<H::Error> {
        // Frames refuse without a reason only when their memory would become too large.
        self.refusal.take().unwrap_or(Refusal::TooMuchMemory)
    }
}
