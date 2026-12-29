//! What instructions cost, and the two kinds of gas.

use crate::frame::{Exit, Step};
use crate::{Message, Rules};

pub const WARM_ACCESS: u64 = 100;
pub const COLD_STORAGE_ACCESS: u64 = 2_100;
/// Given to the called code along with ether, on top of the gas the caller passes on.
pub const CALL_STIPEND: u64 = 2_300;
pub const KECCAK_WORD: u64 = 6;
pub const COPY_WORD: u64 = 3;
pub const INIT_CODE_WORD: u64 = 2;
pub const LOG: u64 = 375;
pub const LOG_BYTE: u64 = 8;
pub const EXPONENT_BYTE: u64 = 50;
pub const SELF_DESTRUCT: u64 = 5_000;

/// Osaka only.
pub const NEW_ACCOUNT: u64 = 25_000;

/// Amsterdam only: writing to an account for the first time.
pub const ACCOUNT_WRITE: u64 = 9_000;

/// Amsterdam only: state gas (EIP-8037), paid for making Ethereum's state larger.
pub mod state {
    pub const BYTE: u64 = 1_530;
    pub const NEW_ACCOUNT: u64 = 120 * BYTE;
    pub const NEW_SLOT: u64 = 64 * BYTE;
    pub const DELEGATION: u64 = 23 * BYTE;
}

/// EIP-7825: the most gas a transaction can use for execution.
const MAX_EXECUTION_GAS: u64 = 1 << 24;

impl Rules {
    pub(crate) fn cold_account_access(self) -> u64 {
        match self {
            Rules::Osaka => 2_600,
            Rules::Amsterdam => 3_000,
        }
    }

    /// Sending ether along with a call. The stipend goes back to the called code.
    pub(crate) fn call_with_value(self) -> u64 {
        match self {
            Rules::Osaka => 9_000,
            Rules::Amsterdam => ACCOUNT_WRITE + CALL_STIPEND,
        }
    }

    pub(crate) fn create(self) -> u64 {
        match self {
            Rules::Osaka => 32_000,
            Rules::Amsterdam => ACCOUNT_WRITE + 3_000,
        }
    }

    /// Reading another account's code costs extra since EIP-8038.
    pub(crate) fn read_code(self) -> u64 {
        match self {
            Rules::Osaka => 0,
            Rules::Amsterdam => WARM_ACCESS,
        }
    }

    pub(crate) fn max_code_size(self) -> usize {
        match self {
            Rules::Osaka => 0x6000,
            Rules::Amsterdam => 0x1_0000,
        }
    }

    pub(crate) fn max_init_code_size(self) -> usize {
        2 * self.max_code_size()
    }
}

pub fn words(length: usize) -> u64 {
    length.div_ceil(32) as u64
}

/// Total price of a memory of this many words.
pub fn memory(words: u64) -> u128 {
    let words = words as u128;
    3 * words + words * words / 512
}

/// Gas of one frame. Amsterdam pays for new state from a reservoir first, and from the ordinary
/// gas once that is empty. The reservoir only exists above [`MAX_EXECUTION_GAS`].
#[derive(Clone, Debug, Default)]
pub struct Gas {
    pub left: u64,
    pub reservoir: u64,
    /// Reservoir when the frame started, which it gets back if it fails.
    reservoir_at_start: u64,
    /// Ordinary gas spent on new state, which is given back before the reservoir is refilled.
    spilled: u64,
}

impl Gas {
    pub fn new(left: u64, reservoir: u64) -> Self {
        Gas {
            left,
            reservoir,
            reservoir_at_start: reservoir,
            spilled: 0,
        }
    }

    #[inline(always)]
    pub fn charge(&mut self, amount: u64) -> Step {
        if self.left < amount {
            return Err(Exit::Halt);
        }
        self.left -= amount;
        Ok(())
    }

    pub fn charge_state(&mut self, amount: u64) -> Step {
        let from_reservoir = amount.min(self.reservoir);
        let spilled = amount - from_reservoir;
        self.charge(spilled)?;
        self.reservoir -= from_reservoir;
        self.spilled += spilled;
        Ok(())
    }

    pub fn refund_state(&mut self, amount: u64) {
        let unspilled = amount.min(self.spilled);
        self.left += unspilled;
        self.spilled -= unspilled;
        self.reservoir += amount - unspilled;
    }

    /// Takes everything but one 64th for a new frame.
    pub fn split(&mut self, requested: u64) -> u64 {
        let granted = requested.min(self.left - self.left / 64);
        self.left -= granted;
        granted
    }

    /// Undoes the state gas of a frame whose changes are undone.
    pub fn roll_back(&mut self) {
        self.left += self.spilled;
        self.spilled = 0;
        self.reservoir = self.reservoir_at_start;
    }

    /// Takes back what a finished frame has left.
    pub fn absorb(&mut self, child: &Gas) {
        self.left += child.left;
        self.reservoir += child.reservoir;
        self.spilled += child.spilled;
        // A child can refund more state gas than it paid. What lands in the reservoir that way
        // first replaces ordinary gas that was spent on state.
        let repaid = self.reservoir.min(self.spilled);
        self.left += repaid;
        self.reservoir -= repaid;
        self.spilled -= repaid;
    }
}

/// Gas around the execution of a message.
pub struct Budget {
    pub execution: Gas,
    /// Least amount a message with this much data pays (EIP-7623 and EIP-7976).
    floor: u64,
    total: u64,
}

impl Budget {
    /// `None` if the gas does not even cover the message itself.
    pub fn new(rules: Rules, message: &Message) -> Option<Self> {
        let bytes = message.data.len() as u64;
        let zeros = message.data.iter().filter(|byte| **byte == 0).count() as u64;
        let tokens = zeros + 4 * (bytes - zeros);
        let slots: u64 = message
            .access_list
            .iter()
            .map(|entry| entry.1.len() as u64)
            .sum();
        let accounts = message.access_list.len() as u64;
        let authorizations = message.authorizations.len() as u64;
        let init_code = match message.to {
            None => INIT_CODE_WORD * words(message.data.len()),
            Some(_) => 0,
        };

        let (intrinsic, floor) = match rules {
            Rules::Osaka => {
                let create = if message.to.is_none() { 32_000 } else { 0 };
                let base = 21_000;
                let lists = 2_400 * accounts + 1_900 * slots + 25_000 * authorizations;
                (
                    base + 4 * tokens + create + init_code + lists,
                    base + 10 * tokens,
                )
            }
            Rules::Amsterdam => {
                let recipient = match message.to {
                    None => rules.create(),
                    Some(to) if to == message.from => 0,
                    Some(_) if message.value.is_zero() => rules.cold_account_access(),
                    Some(_) => rules.cold_account_access() + 6_000,
                };
                let base = 12_000 + recipient;
                let list_data = 16 * 4 * (20 * accounts + 32 * slots);
                let lists = 2_900 * accounts + 2_000 * slots + list_data;
                let authorization = 101 * 16 + 3_000 + 3_000 + 2 * WARM_ACCESS;
                (
                    base + 4 * tokens + init_code + lists + authorization * authorizations,
                    base + 16 * 4 * bytes + list_data,
                )
            }
        };

        if message.gas < intrinsic.max(floor) {
            return None;
        }
        let available = message.gas - intrinsic;
        let left = match rules {
            Rules::Osaka => available,
            Rules::Amsterdam => available.min(MAX_EXECUTION_GAS.checked_sub(intrinsic)?),
        };
        Some(Budget {
            execution: Gas::new(left, available - left),
            floor,
            total: message.gas,
        })
    }

    pub fn used(&self, left: &Gas, refund: i64) -> u64 {
        let used = self.total - left.left - left.reservoir;
        let refund = (refund.max(0) as u64).min(used / 5);
        (used - refund).max(self.floor)
    }

    /// Everything but the reservoir, which is never lost.
    pub fn used_by_halt(&self) -> u64 {
        self.used(&Gas::new(0, self.execution.reservoir), 0)
    }
}
