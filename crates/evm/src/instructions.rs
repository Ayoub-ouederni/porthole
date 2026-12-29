//! Every instruction that stays inside its frame.
//!
//! Each one is a function of its own, reached through a table. A single large `match` would be
//! fourteen times more expensive on Stellar: its Wasm engine charges for a whole block of code
//! when it enters it, including the branches that are not taken.

use crate::calls::Kind;
use crate::frame::{copy, Exit, Step};
use crate::gas;
use crate::words::{self, flag, saturate, small, to_address, to_bytes};
use crate::{Address, Evm, Hash, Host, Log, Refusal, Rules, U256};
use alloc::vec::Vec;

pub struct Instruction<H: Host> {
    /// Paid before the instruction starts. Some charge more when they know how much.
    pub gas: u64,
    pub run: fn(&mut Evm<H>) -> Step,
}

macro_rules! binary {
    ($name:ident, |$a:ident, $b:ident| $result:expr) => {
        fn $name(&mut self) -> Step {
            let $a = self.frame.pop()?;
            let top = self.frame.top()?;
            let $b = *top;
            *top = $result;
            Ok(())
        }
    };
}

macro_rules! unary {
    ($name:ident, |$a:ident| $result:expr) => {
        fn $name(&mut self) -> Step {
            let top = self.frame.top()?;
            let $a = *top;
            *top = $result;
            Ok(())
        }
    };
}

/// Instructions that only put a word on the stack.
macro_rules! constant {
    ($name:ident, |$machine:ident| $result:expr) => {
        fn $name(&mut self) -> Step {
            let $machine = &*self;
            let word = $result;
            self.frame.push(word)
        }
    };
}

/// Copies from a buffer to memory.
macro_rules! copier {
    ($name:ident, |$frame:ident| $source:expr) => {
        fn $name(&mut self) -> Step {
            let $frame = &mut self.frame;
            let (target, offset, length) = ($frame.pop()?, $frame.pop()?, $frame.pop()?);
            $frame.charge_words(&length, gas::COPY_WORD)?;
            let target = $frame.span(&target, &length)?;
            copy(&mut $frame.memory, target, $source, &offset);
            Ok(())
        }
    };
}

impl<H: Host> Evm<H> {
    pub(crate) const INSTRUCTIONS: &'static [Instruction<H>; 256] = &Self::instructions();

    const fn instructions() -> [Instruction<H>; 256] {
        let mut table = [const {
            Instruction {
                gas: 0,
                run: Self::invalid,
            }
        }; 256];
        macro_rules! set {
            ($($code:literal $gas:literal $run:expr;)*) => {
                $(table[$code] = Instruction { gas: $gas, run: $run };)*
            };
        }
        macro_rules! numbered {
            ($first:literal $gas:literal $name:ident: $($n:literal)*) => {
                $(table[$first + $n] = Instruction { gas: $gas, run: Self::$name::<$n> };)*
            };
        }
        set! {
            0x00 0 Self::stop;
            0x01 3 Self::add;
            0x02 5 Self::mul;
            0x03 3 Self::sub;
            0x04 5 Self::div;
            0x05 5 Self::sdiv;
            0x06 5 Self::modulo;
            0x07 5 Self::smod;
            0x08 8 Self::addmod;
            0x09 8 Self::mulmod;
            0x0a 10 Self::exp;
            0x0b 5 Self::signextend;
            0x10 3 Self::lt;
            0x11 3 Self::gt;
            0x12 3 Self::slt;
            0x13 3 Self::sgt;
            0x14 3 Self::eq;
            0x15 3 Self::iszero;
            0x16 3 Self::and;
            0x17 3 Self::or;
            0x18 3 Self::xor;
            0x19 3 Self::not;
            0x1a 3 Self::byte;
            0x1b 3 Self::shl;
            0x1c 3 Self::shr;
            0x1d 3 Self::sar;
            0x1e 5 Self::clz;
            0x20 30 Self::keccak256;
            0x30 2 Self::address;
            0x31 0 Self::balance_of;
            0x32 2 Self::origin;
            0x33 2 Self::caller;
            0x34 2 Self::callvalue;
            0x35 3 Self::calldataload;
            0x36 2 Self::calldatasize;
            0x37 3 Self::calldatacopy;
            0x38 2 Self::codesize;
            0x39 3 Self::codecopy;
            0x3a 2 Self::gasprice;
            0x3b 0 Self::extcodesize;
            0x3c 0 Self::extcodecopy;
            0x3d 2 Self::returndatasize;
            0x3e 3 Self::returndatacopy;
            0x3f 0 Self::extcodehash;
            0x40 20 Self::blockhash;
            0x41 2 Self::coinbase;
            0x42 2 Self::timestamp;
            0x43 2 Self::number;
            0x44 2 Self::prevrandao;
            0x45 2 Self::gaslimit;
            0x46 2 Self::chainid;
            0x47 5 Self::selfbalance;
            0x48 2 Self::basefee;
            0x49 3 Self::blobhash;
            0x4a 2 Self::blobbasefee;
            0x4b 2 Self::slotnum;
            0x50 2 Self::pop;
            0x51 3 Self::mload;
            0x52 3 Self::mstore;
            0x53 3 Self::mstore8;
            0x54 0 Self::sload;
            0x55 0 Self::sstore;
            0x56 8 Self::jump;
            0x57 10 Self::jumpi;
            0x58 2 Self::pc;
            0x59 2 Self::msize;
            0x5a 2 Self::gas;
            0x5b 1 Self::jumpdest;
            0x5c 100 Self::tload;
            0x5d 100 Self::tstore;
            0x5e 3 Self::mcopy;
            0x5f 2 Self::push0;
            0x60 3 Self::push1;
            0xe6 3 Self::dupn;
            0xe7 3 Self::swapn;
            0xe8 3 Self::exchange;
            0xf0 0 |machine| machine.create(false);
            0xf1 0 |machine| machine.call(Kind::Call);
            0xf2 0 |machine| machine.call(Kind::CallCode);
            0xf3 0 |machine| machine.finish(Exit::Return);
            0xf4 0 |machine| machine.call(Kind::DelegateCall);
            0xf5 0 |machine| machine.create(true);
            0xfa 0 |machine| machine.call(Kind::StaticCall);
            0xfd 0 |machine| machine.finish(Exit::Revert);
            0xff 0 Self::self_destruct;
        }
        // PUSH2 is 0x61, DUP1 0x80, SWAP1 0x90, LOG0 0xa0.
        numbered!(0x5f 3 push: 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26
            27 28 29 30 31 32);
        numbered!(0x7f 3 dup: 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16);
        numbered!(0x8f 3 swap: 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16);
        numbered!(0xa0 375 log: 0 1 2 3 4);
        table
    }

    fn invalid(&mut self) -> Step {
        Err(Exit::Halt)
    }

    fn stop(&mut self) -> Step {
        Err(Exit::Stop)
    }

    // Arithmetic

    binary!(add, |a, b| a.wrapping_add(b));
    binary!(mul, |a, b| a.wrapping_mul(b));
    binary!(sub, |a, b| a.wrapping_sub(b));
    binary!(div, |a, b| words::divide(a, b).0);
    binary!(sdiv, |a, b| words::divide_signed(a, b));
    binary!(modulo, |a, b| words::divide(a, b).1);
    binary!(smod, |a, b| words::remainder_signed(a, b));
    binary!(signextend, |size, word| words::extend_sign(&size, word));

    fn addmod(&mut self) -> Step {
        let (a, b) = (self.frame.pop()?, self.frame.pop()?);
        let modulus = self.frame.top()?;
        // Both functions of `ruint` give zero for a zero modulus, as Ethereum does.
        *modulus = words::add_modulo(a, b, *modulus);
        Ok(())
    }

    fn mulmod(&mut self) -> Step {
        let (a, b) = (self.frame.pop()?, self.frame.pop()?);
        let modulus = self.frame.top()?;
        *modulus = words::multiply_modulo(a, b, *modulus);
        Ok(())
    }

    fn exp(&mut self) -> Step {
        let base = self.frame.pop()?;
        let exponent = *self.frame.top()?;
        let bytes = exponent.bit_len().div_ceil(8) as u64;
        self.frame.gas.charge(gas::EXPONENT_BYTE * bytes)?;
        *self.frame.top()? = base.wrapping_pow(exponent);
        Ok(())
    }

    // Comparison and bits

    binary!(lt, |a, b| flag(a < b));
    binary!(gt, |a, b| flag(a > b));
    binary!(slt, |a, b| flag(words::less_signed(&a, &b)));
    binary!(sgt, |a, b| flag(words::less_signed(&b, &a)));
    binary!(eq, |a, b| flag(a == b));
    unary!(iszero, |a| flag(a.is_zero()));
    binary!(and, |a, b| a & b);
    binary!(or, |a, b| a | b);
    binary!(xor, |a, b| a ^ b);
    unary!(not, |a| !a);
    binary!(byte, |index, word| match saturate(&index) {
        index @ 0..=31 => small(word.byte(31 - index as usize) as u64),
        _ => U256::ZERO,
    });
    binary!(shl, |count, word| match saturate(&count) {
        count @ 0..=255 => words::shift_left(&word, count as usize),
        _ => U256::ZERO,
    });
    binary!(shr, |count, word| match saturate(&count) {
        count @ 0..=255 => words::shift_right(&word, count as usize),
        _ => U256::ZERO,
    });
    binary!(sar, |count, word| words::shift_right_signed(word, &count));
    unary!(clz, |a| small(a.leading_zeros() as u64));

    fn keccak256(&mut self) -> Step {
        let (offset, length) = (self.frame.pop()?, self.frame.pop()?);
        self.frame.charge_words(&length, gas::KECCAK_WORD)?;
        let data = self.frame.span(&offset, &length)?;
        let hash = self.host.keccak256(&self.frame.memory[data.range()]);
        self.frame.push(words::from_bytes(&hash))
    }

    // The frame and the transaction

    constant!(address, |machine| words::from_address(
        &machine.frame.address
    ));
    constant!(origin, |machine| words::from_address(&machine.origin));
    constant!(caller, |machine| words::from_address(&machine.frame.caller));
    constant!(callvalue, |machine| machine.frame.value);
    constant!(calldatasize, |machine| small(
        machine.frame.input.len() as u64
    ));
    constant!(codesize, |machine| small(
        machine.frame.code.bytes().len() as u64
    ));
    constant!(gasprice, |machine| machine.gas_price);
    constant!(returndatasize, |machine| small(
        machine.frame.returned.len() as u64
    ));
    copier!(calldatacopy, |frame| &frame.input);
    copier!(codecopy, |frame| frame.code.bytes());

    fn calldataload(&mut self) -> Step {
        let offset = saturate(self.frame.top()?);
        let word = if offset < self.frame.input.len() as u64 {
            words::read(&self.frame.input, offset as usize)
        } else {
            U256::ZERO
        };
        *self.frame.top()? = word;
        Ok(())
    }

    /// The only copy that fails, instead of adding zeros, when its source is too short.
    fn returndatacopy(&mut self) -> Step {
        let frame = &mut self.frame;
        let (target, offset, length) = (frame.pop()?, frame.pop()?, frame.pop()?);
        let end = saturate(&offset).checked_add(saturate(&length));
        if end.is_none_or(|end| end > frame.returned.len() as u64) {
            return Err(Exit::Halt);
        }
        frame.charge_words(&length, gas::COPY_WORD)?;
        let target = frame.span(&target, &length)?;
        copy(&mut frame.memory, target, &frame.returned, &offset);
        Ok(())
    }

    fn blobhash(&mut self) -> Step {
        let index = saturate(self.frame.top()?);
        let hash = usize::try_from(index)
            .ok()
            .and_then(|index| self.blob_hashes.get(index));
        let word = hash.map_or(U256::ZERO, words::from_bytes);
        *self.frame.top()? = word;
        Ok(())
    }

    // Other accounts

    /// Takes an address off the stack, pays for the access and loads the account.
    fn pop_account(&mut self, surcharge: u64) -> Result<usize, Exit> {
        let address: Address = to_address(&self.frame.pop()?);
        let account = self.state.account(&address);
        let was_cold = self.state.warm(account);
        let price = self.account_access(was_cold) + surcharge;
        self.frame.gas.charge(price)?;
        self.load(account)?;
        Ok(account)
    }

    fn balance_of(&mut self) -> Step {
        let account = self.pop_account(0)?;
        let balance = self.state.accounts.entries[account].account.balance;
        self.frame.push(balance)
    }

    fn selfbalance(&mut self) -> Step {
        let balance = self.balance()?;
        self.frame.push(balance)
    }

    fn extcodehash(&mut self) -> Step {
        let account = self.pop_account(0)?;
        let entry = &self.state.accounts.entries[account];
        let word = if entry.is_empty() {
            U256::ZERO
        } else {
            words::from_bytes(&entry.account.code_hash)
        };
        self.frame.push(word)
    }

    fn extcodesize(&mut self) -> Step {
        let account = self.pop_account(self.environment.rules.read_code())?;
        let code = self.load_code(account)?;
        self.frame.push(small(code.bytes().len() as u64))
    }

    fn extcodecopy(&mut self) -> Step {
        let account = self.pop_account(self.environment.rules.read_code())?;
        let frame = &mut self.frame;
        let (target, offset, length) = (frame.pop()?, frame.pop()?, frame.pop()?);
        frame.charge_words(&length, gas::COPY_WORD)?;
        let target = frame.span(&target, &length)?;
        let code = self.load_code(account)?;
        copy(&mut self.frame.memory, target, code.bytes(), &offset);
        Ok(())
    }

    // The block

    constant!(coinbase, |machine| words::from_address(
        &machine.environment.fee_recipient
    ));
    constant!(timestamp, |machine| small(machine.environment.timestamp));
    constant!(number, |machine| small(machine.environment.number));
    constant!(prevrandao, |machine| words::from_bytes(
        &machine.environment.prev_randao
    ));
    constant!(gaslimit, |machine| small(machine.environment.gas_limit));
    constant!(chainid, |machine| small(machine.environment.chain_id));
    constant!(basefee, |machine| machine.environment.base_fee);

    fn blockhash(&mut self) -> Step {
        let number = saturate(self.frame.top()?);
        let current = self.environment.number;
        let word = if number < current && current - number <= 256 {
            let result = self.host.block_hash(number);
            words::from_bytes(&self.accept(result)?)
        } else {
            U256::ZERO
        };
        *self.frame.top()? = word;
        Ok(())
    }

    fn blobbasefee(&mut self) -> Step {
        match self.environment.blob_base_fee {
            Some(fee) => self.frame.push(fee),
            None => Err(self.refuse(Refusal::BlobBaseFee)),
        }
    }

    /// EIP-7843.
    fn slotnum(&mut self) -> Step {
        if self.environment.rules == Rules::Osaka {
            return Err(Exit::Halt);
        }
        self.frame.push(small(self.environment.slot_number))
    }

    // Memory

    fn mload(&mut self) -> Step {
        let offset = *self.frame.top()?;
        let start = self.frame.touch(&offset, 32)?;
        let mut bytes = [0; 32];
        bytes.copy_from_slice(&self.frame.memory[start..start + 32]);
        *self.frame.top()? = words::from_bytes(&bytes);
        Ok(())
    }

    fn mstore(&mut self) -> Step {
        let (offset, word) = (self.frame.pop()?, self.frame.pop()?);
        let start = self.frame.touch(&offset, 32)?;
        words::write(&word, &mut self.frame.memory[start..start + 32]);
        Ok(())
    }

    fn mstore8(&mut self) -> Step {
        let (offset, word) = (self.frame.pop()?, self.frame.pop()?);
        let start = self.frame.touch(&offset, 1)?;
        self.frame.memory[start] = word.as_limbs()[0] as u8;
        Ok(())
    }

    constant!(msize, |machine| small(machine.frame.memory.len() as u64));

    fn mcopy(&mut self) -> Step {
        let frame = &mut self.frame;
        let (target, source, length) = (frame.pop()?, frame.pop()?, frame.pop()?);
        frame.charge_words(&length, gas::COPY_WORD)?;
        let source = frame.span(&source, &length)?;
        let target = frame.span(&target, &length)?;
        frame.memory.copy_within(source.range(), target.start);
        Ok(())
    }

    // Storage

    fn sload(&mut self) -> Step {
        let key = *self.frame.top()?;
        let slot = self.state.slot(self.frame.account, &key);
        let price = if self.state.warm_slot(slot) {
            gas::COLD_STORAGE_ACCESS
        } else {
            gas::WARM_ACCESS
        };
        self.frame.gas.charge(price)?;
        self.load_slot(slot)?;
        *self.frame.top()? = self.state.slots.entries[slot].value;
        Ok(())
    }

    fn sstore(&mut self) -> Step {
        if self.frame.is_static || self.frame.gas.left <= gas::CALL_STIPEND {
            return Err(Exit::Halt);
        }
        let (key, new) = (self.frame.pop()?, self.frame.pop()?);
        let slot = self.state.slot(self.frame.account, &key);
        let was_cold = self.state.warm_slot(slot);
        self.load_slot(slot)?;
        let entry = &self.state.slots.entries[slot];
        let (original, current) = (entry.original, entry.value);
        let changes = current != new;
        let first_change = changes && original == current;
        let restores = changes && original == new;
        let (clearing, restoring_zero, restoring) = match self.environment.rules {
            Rules::Osaka => {
                let mut price = if was_cold {
                    gas::COLD_STORAGE_ACCESS
                } else {
                    0
                };
                price += match (first_change, original.is_zero()) {
                    (true, true) => 20_000,
                    (true, false) => 2_900,
                    (false, _) => gas::WARM_ACCESS,
                };
                self.frame.gas.charge(price)?;
                (4_800, 19_900, 2_800)
            }
            Rules::Amsterdam => {
                let mut price = if was_cold {
                    gas::COLD_STORAGE_ACCESS
                } else {
                    gas::WARM_ACCESS
                };
                if first_change {
                    price += 10_000;
                }
                // The refund comes first: it can pay for the access.
                if restores && original.is_zero() {
                    self.frame.gas.refund_state(gas::state::NEW_SLOT);
                }
                self.frame.gas.charge(price)?;
                if first_change && original.is_zero() {
                    self.frame.gas.charge_state(gas::state::NEW_SLOT)?;
                }
                (11_616, 10_000, 10_000)
            }
        };
        if changes && !original.is_zero() {
            if current.is_zero() {
                self.state.refund -= clearing;
            } else if new.is_zero() {
                self.state.refund += clearing;
            }
        }
        if restores {
            self.state.refund += if original.is_zero() {
                restoring_zero
            } else {
                restoring
            };
        }
        if changes {
            self.state.set_slot(slot, new);
        }
        Ok(())
    }

    fn tload(&mut self) -> Step {
        let key = *self.frame.top()?;
        let value = self.state.transient(self.frame.account, &key);
        *self.frame.top()? = value;
        Ok(())
    }

    fn tstore(&mut self) -> Step {
        if self.frame.is_static {
            return Err(Exit::Halt);
        }
        let (key, value) = (self.frame.pop()?, self.frame.pop()?);
        self.state.set_transient(self.frame.account, key, value);
        Ok(())
    }

    fn log<const TOPICS: usize>(&mut self) -> Step {
        if self.frame.is_static {
            return Err(Exit::Halt);
        }
        let frame = &mut self.frame;
        let (offset, length) = (frame.pop()?, frame.pop()?);
        frame.gas.charge(gas::LOG * TOPICS as u64)?;
        let data_price = gas::LOG_BYTE.checked_mul(saturate(&length));
        frame.gas.charge(data_price.ok_or(Exit::Halt)?)?;
        let data = frame.span(&offset, &length)?;
        let mut topics: [Hash; TOPICS] = [[0; 32]; TOPICS];
        for topic in &mut topics {
            *topic = to_bytes(&frame.pop()?);
        }
        if H::TRANSACTIONS {
            self.state.logs.push(Log {
                address: frame.address,
                topics: Vec::from(topics),
                data: frame.memory[data.range()].to_vec(),
            });
        }
        Ok(())
    }

    // Control

    fn jump_to(&mut self, target: &U256) -> Step {
        // The conversion cannot lose anything that matters: code is far shorter than 2^32.
        let target = usize::try_from(saturate(target)).map_err(|_| Exit::Halt)?;
        if !self.frame.code.is_jump_target(target) {
            return Err(Exit::Halt);
        }
        self.frame.position = target;
        Ok(())
    }

    fn jump(&mut self) -> Step {
        let target = self.frame.pop()?;
        self.jump_to(&target)
    }

    fn jumpi(&mut self) -> Step {
        let (target, condition) = (self.frame.pop()?, self.frame.pop()?);
        if condition.is_zero() {
            return Ok(());
        }
        self.jump_to(&target)
    }

    fn jumpdest(&mut self) -> Step {
        Ok(())
    }

    constant!(pc, |machine| small(machine.frame.position as u64 - 1));
    constant!(gas, |machine| small(machine.frame.gas.left));

    /// `RETURN` and `REVERT`.
    fn finish(&mut self, exit: Exit) -> Step {
        let (offset, length) = (self.frame.pop()?, self.frame.pop()?);
        let data = self.frame.span(&offset, &length)?;
        self.output.clear();
        self.output
            .extend_from_slice(&self.frame.memory[data.range()]);
        Err(exit)
    }

    // The stack

    fn pop(&mut self) -> Step {
        self.frame.pop().map(|_| ())
    }

    fn push0(&mut self) -> Step {
        self.frame.push(U256::ZERO)
    }

    fn push1(&mut self) -> Step {
        let frame = &mut self.frame;
        let word = small(frame.code.padded()[frame.position] as u64);
        frame.position += 1;
        frame.push(word)
    }

    fn push<const BYTES: usize>(&mut self) -> Step {
        let frame = &mut self.frame;
        let operand = &frame.code.padded()[frame.position..frame.position + BYTES];
        let mut limbs = [0; 4];
        // Whole limbs from the end, then the bytes that are left at the start.
        let mut end = BYTES;
        let mut i = 0;
        while end >= 8 {
            let mut limb = [0; 8];
            limb.copy_from_slice(&operand[end - 8..end]);
            limbs[i] = u64::from_be_bytes(limb);
            end -= 8;
            i += 1;
        }
        if end > 0 {
            for byte in &operand[..end] {
                limbs[i] = limbs[i] << 8 | *byte as u64;
            }
        }
        frame.position += BYTES;
        frame.push(U256::from_limbs(limbs))
    }

    fn dup<const DEPTH: usize>(&mut self) -> Step {
        self.duplicate(DEPTH)
    }

    fn swap<const DEPTH: usize>(&mut self) -> Step {
        self.exchange_words(0, DEPTH)
    }

    #[inline(always)]
    fn duplicate(&mut self, depth: usize) -> Step {
        let stack = &self.frame.stack;
        let position = stack.len().checked_sub(depth).ok_or(Exit::Halt)?;
        let word = stack[position];
        self.frame.push(word)
    }

    /// Swaps two words, counted from the top. `b` is the deeper one.
    #[inline(always)]
    fn exchange_words(&mut self, a: usize, b: usize) -> Step {
        let stack = &mut self.frame.stack;
        let top = stack.len().checked_sub(1).ok_or(Exit::Halt)?;
        let deep = top.checked_sub(b).ok_or(Exit::Halt)?;
        stack.swap(top - a, deep);
        Ok(())
    }

    /// Operand of the instructions of EIP-8024, which only exist since Amsterdam.
    fn immediate(&mut self) -> Result<u8, Exit> {
        if self.environment.rules == Rules::Osaka {
            return Err(Exit::Halt);
        }
        let frame = &mut self.frame;
        let byte = frame.code.padded()[frame.position];
        frame.position += 1;
        Ok(byte)
    }

    /// Operands that would look like `JUMPDEST` or `PUSH` do not exist, so that the search for
    /// jump targets stays the same.
    fn immediate_depth(&mut self) -> Result<usize, Exit> {
        match self.immediate()? {
            91..=127 => Err(Exit::Halt),
            byte => Ok(byte.wrapping_add(145) as usize),
        }
    }

    fn dupn(&mut self) -> Step {
        let depth = self.immediate_depth()?;
        self.duplicate(depth)
    }

    fn swapn(&mut self) -> Step {
        let depth = self.immediate_depth()?;
        self.exchange_words(0, depth)
    }

    fn exchange(&mut self) -> Step {
        let byte = self.immediate()?;
        if matches!(byte, 82..=127) {
            return Err(Exit::Halt);
        }
        let pair = (byte ^ 143) as usize;
        let (q, r) = (pair / 16, pair % 16);
        if q < r {
            self.exchange_words(q + 1, r + 1)
        } else {
            self.exchange_words(r + 1, 29 - q)
        }
    }
}
