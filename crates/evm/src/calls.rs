//! Instructions that start another frame, and `SELFDESTRUCT`.

use crate::frame::{Exit, Purpose, Span, Step};
use crate::gas::{self, Gas};
use crate::machine::Entry;
use crate::words::{saturate, to_address, to_bytes};
use crate::{precompiles, Address, Code, Evm, Host, Rules, U256};
use alloc::rc::Rc;

const MAX_DEPTH: usize = 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Call,
    /// Runs the other account's code on this account's storage.
    CallCode,
    /// The same, and the code also sees this frame's caller and value.
    DelegateCall,
    /// Changes nothing, or fails.
    StaticCall,
}

impl<H: Host> Evm<H> {
    pub(crate) fn call(&mut self, kind: Kind) -> Step {
        let rules = self.environment.rules;
        let frame = &mut self.frame;
        let requested = saturate(&frame.pop()?);
        let target = to_address(&frame.pop()?);
        let value = match kind {
            Kind::Call | Kind::CallCode => frame.pop()?,
            Kind::DelegateCall | Kind::StaticCall => U256::ZERO,
        };
        let input = [frame.pop()?, frame.pop()?];
        let output = [frame.pop()?, frame.pop()?];
        let has_value = !value.is_zero();
        if kind == Kind::Call && has_value && frame.is_static {
            return Err(Exit::Halt);
        }
        let input = frame.span(&input[0], &input[1])?;
        let output = frame.span(&output[0], &output[1])?;

        // Whose code runs.
        let target_account = self.state.account(&target);
        let was_cold = self.state.warm(target_account);
        self.frame.gas.charge(self.account_access(was_cold))?;
        if has_value {
            self.frame.gas.charge(rules.call_with_value())?;
            self.load(target_account)?;
        }
        let mut code = self.load_code(target_account)?;
        let mut precompile = precompiles::id(&target);
        if let Some(delegate) = code.delegate() {
            let delegate = self.state.account(&delegate);
            let was_cold = self.state.warm(delegate);
            self.frame.gas.charge(self.account_access(was_cold))?;
            code = self.load_code(delegate)?;
            precompile = None;
        }

        // Ether for an account that does not exist creates it.
        let creates = kind == Kind::Call
            && has_value
            && self.state.accounts.entries[target_account].is_empty();
        let pays_new_account = creates && rules == Rules::Amsterdam;
        if pays_new_account {
            self.frame.gas.charge_state(gas::state::NEW_ACCOUNT)?;
        } else if creates {
            self.frame.gas.charge(gas::NEW_ACCOUNT)?;
        }

        let mut granted = self.frame.gas.split(requested);
        if has_value {
            granted += gas::CALL_STIPEND;
        }
        self.frame.returned.clear();
        if self.callers.len() >= MAX_DEPTH || has_value && self.balance()? < value {
            self.frame.gas.left += granted;
            if pays_new_account {
                self.frame.gas.refund_state(gas::state::NEW_ACCOUNT);
            }
            return self.frame.push(U256::ZERO);
        }

        let here = self.frame.account;
        let entry = Entry {
            code,
            precompile,
            account: match kind {
                Kind::Call | Kind::StaticCall => target_account,
                Kind::CallCode | Kind::DelegateCall => here,
            },
            caller: match kind {
                Kind::DelegateCall => self.frame.caller,
                _ => self.frame.address,
            },
            value: match kind {
                Kind::DelegateCall => self.frame.value,
                _ => value,
            },
            payer: match kind {
                Kind::Call => Some(here),
                _ => None,
            },
            gas: self.gas_for_child(granted),
            is_static: self.frame.is_static || kind == Kind::StaticCall,
            purpose: Purpose::Call {
                output: output.start,
                capacity: output.length,
                pays_new_account,
            },
        };
        self.suspend();
        if let Some(caller) = self.callers.last() {
            self.frame
                .input
                .extend_from_slice(&caller.memory[input.range()]);
        }
        self.enter(entry)
    }

    /// State gas has no 64ths: the child gets the whole reservoir and returns the rest.
    fn gas_for_child(&mut self, granted: u64) -> Gas {
        Gas::new(granted, core::mem::take(&mut self.frame.gas.reservoir))
    }

    /// `CREATE`, or `CREATE2` if `salted`.
    pub(crate) fn create(&mut self, salted: bool) -> Step {
        let rules = self.environment.rules;
        let frame = &mut self.frame;
        if frame.is_static {
            return Err(Exit::Halt);
        }
        let value = frame.pop()?;
        let (offset, length) = (frame.pop()?, frame.pop()?);
        let salt = if salted { Some(frame.pop()?) } else { None };
        frame.gas.charge(rules.create())?;
        frame.charge_words(&length, gas::INIT_CODE_WORD)?;
        if salted {
            frame.charge_words(&length, gas::KECCAK_WORD)?;
        }
        let code = frame.span(&offset, &length)?;
        if code.length > rules.max_init_code_size() {
            return Err(Exit::Halt);
        }
        frame.returned.clear();

        let creator = self.frame.account;
        let balance = self.balance()?;
        let nonce = self.state.accounts.entries[creator].account.nonce;
        if self.callers.len() >= MAX_DEPTH || balance < value || nonce == u64::MAX {
            return self.frame.push(U256::ZERO);
        }
        let address = match salt {
            None => self.create_address(&self.frame.address.clone(), nonce),
            Some(salt) => self.create2_address(&salt, code),
        };
        let account = self.state.account(&address);
        self.state.warm(account);
        self.load(account)?;
        let pays_new_account =
            rules == Rules::Amsterdam && self.state.accounts.entries[account].is_empty();
        if pays_new_account {
            self.frame.gas.charge_state(gas::state::NEW_ACCOUNT)?;
        }
        let granted = self.frame.gas.split(u64::MAX);
        self.state.increment_nonce(creator);
        if !self.can_create(account) {
            return self.frame.push(U256::ZERO);
        }

        let entry = Entry {
            code: Rc::new(Code::new(self.frame.memory[code.range()].to_vec())),
            precompile: None,
            account,
            caller: self.frame.address,
            value,
            payer: Some(creator),
            gas: self.gas_for_child(granted),
            is_static: false,
            purpose: Purpose::Create { pays_new_account },
        };
        self.suspend();
        self.enter(entry)
    }

    /// Whether the place for a new contract is free.
    pub(crate) fn can_create(&self, account: usize) -> bool {
        let account = &self.state.accounts.entries[account].account;
        account.nonce == 0 && account.code_hash == crate::code::EMPTY_CODE
    }

    /// Keccak-256 of the RLP list of creator and nonce.
    pub(crate) fn create_address(&mut self, creator: &Address, nonce: u64) -> Address {
        let nonce = nonce.to_be_bytes();
        let digits = &nonce[nonce.iter().take_while(|byte| **byte == 0).count()..];
        let mut encoded = [0; 31];
        encoded[1] = 0x80 + 20;
        encoded[2..22].copy_from_slice(creator);
        let length = match digits {
            [digit] if *digit < 0x80 => {
                encoded[22] = *digit;
                23
            }
            _ => {
                encoded[22] = 0x80 + digits.len() as u8;
                encoded[23..23 + digits.len()].copy_from_slice(digits);
                23 + digits.len()
            }
        };
        encoded[0] = 0xc0 + (length - 1) as u8;
        last_20(&self.host.keccak256(&encoded[..length]))
    }

    fn create2_address(&mut self, salt: &U256, code: Span) -> Address {
        let code_hash = self.host.keccak256(&self.frame.memory[code.range()]);
        let mut preimage = [0; 85];
        preimage[0] = 0xff;
        preimage[1..21].copy_from_slice(&self.frame.address);
        preimage[21..53].copy_from_slice(&to_bytes(salt));
        preimage[53..].copy_from_slice(&code_hash);
        last_20(&self.host.keccak256(&preimage))
    }

    /// Balance of the account whose code runs.
    pub(crate) fn balance(&mut self) -> Result<U256, Exit> {
        self.load(self.frame.account)?;
        Ok(self.state.accounts.entries[self.frame.account]
            .account
            .balance)
    }

    /// Sends all ether away. The account itself only disappears if this call created it.
    pub(crate) fn self_destruct(&mut self) -> Step {
        let rules = self.environment.rules;
        let target = to_address(&self.frame.pop()?);
        if self.frame.is_static {
            return Err(Exit::Halt);
        }
        let account = self.frame.account;
        let target_account = self.state.account(&target);
        self.frame.gas.charge(gas::SELF_DESTRUCT)?;
        if self.state.warm(target_account) {
            self.frame.gas.charge(rules.cold_account_access())?;
        }
        self.load(target_account)?;
        let balance = self.balance()?;
        if !balance.is_zero() && self.state.accounts.entries[target_account].is_empty() {
            match rules {
                Rules::Osaka => self.frame.gas.charge(gas::NEW_ACCOUNT)?,
                Rules::Amsterdam => {
                    self.frame.gas.charge(gas::ACCOUNT_WRITE)?;
                    self.frame.gas.charge_state(gas::state::NEW_ACCOUNT)?;
                }
            }
        }
        if target_account != account {
            self.state.transfer(account, target_account, balance);
            let address = self.frame.address;
            self.log_transfer(&address, &target, &balance);
        }
        if self.state.accounts.entries[account].created {
            if rules == Rules::Osaka {
                self.state.set_balance(account, U256::ZERO);
            }
            self.state.destroy(account);
        }
        Err(Exit::Stop)
    }
}

fn last_20(hash: &[u8; 32]) -> Address {
    let mut address = [0; 20];
    address.copy_from_slice(&hash[12..]);
    address
}
