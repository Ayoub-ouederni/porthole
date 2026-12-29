//! What belongs to one running contract: its stack, its memory and its gas.

use crate::gas::{self, Gas};
use crate::state::Checkpoint;
use crate::words::saturate;
use crate::{Address, Code, U256};
use alloc::rc::Rc;
use alloc::vec::Vec;

/// Why a frame does not go on to its next instruction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Exit {
    Stop,
    Return,
    Revert,
    /// An error that costs all gas.
    Halt,
    /// Not Ethereum's doing: there is no answer. The machine keeps the reason.
    Refuse,
}

pub type Step = Result<(), Exit>;

const MAX_STACK: usize = 1024;

/// More would not fit into a Stellar transaction. Ethereum has no limit, only a price.
const MAX_MEMORY: u64 = 16 << 20;

/// What the caller does with the result.
#[derive(Clone, Copy, Debug, Default)]
pub enum Purpose {
    /// Copies the output to this place in its memory.
    #[default]
    Nothing,
    Call {
        output: usize,
        capacity: usize,
        pays_new_account: bool,
    },
    Create {
        pays_new_account: bool,
    },
}

#[derive(Default)]
pub struct Frame {
    pub gas: Gas,
    pub position: usize,
    pub code: Rc<Code>,
    pub stack: Vec<U256>,
    /// Always a multiple of 32 bytes.
    pub memory: Vec<u8>,
    pub input: Vec<u8>,
    /// Output of the last call this frame made.
    pub returned: Vec<u8>,
    /// The account whose storage and balance the code uses.
    pub account: usize,
    pub address: Address,
    pub caller: Address,
    pub value: U256,
    pub is_static: bool,
    pub checkpoint: Checkpoint,
    pub purpose: Purpose,
}

/// Part of a memory. An empty one starts at zero, whatever the code said.
#[derive(Clone, Copy, Debug)]
pub struct Span {
    pub start: usize,
    pub length: usize,
}

impl Span {
    pub fn end(self) -> usize {
        self.start + self.length
    }

    pub fn range(self) -> core::ops::Range<usize> {
        self.start..self.end()
    }
}

impl Frame {
    #[inline(always)]
    pub fn pop(&mut self) -> Result<U256, Exit> {
        self.stack.pop().ok_or(Exit::Halt)
    }

    #[inline(always)]
    pub fn top(&mut self) -> Result<&mut U256, Exit> {
        self.stack.last_mut().ok_or(Exit::Halt)
    }

    #[inline(always)]
    pub fn push(&mut self, word: U256) -> Step {
        if self.stack.len() >= MAX_STACK {
            return Err(Exit::Halt);
        }
        self.stack.push(word);
        Ok(())
    }

    /// Makes memory cover `length` bytes from `offset` on and pays for it.
    #[inline(always)]
    pub fn touch(&mut self, offset: &U256, length: usize) -> Result<usize, Exit> {
        let start = saturate(offset);
        if start < self.memory.len() as u64 && start as usize + length <= self.memory.len() {
            return Ok(start as usize);
        }
        self.grow(start.checked_add(length as u64).ok_or(Exit::Halt)?)?;
        Ok(start as usize)
    }

    /// Like [`Self::touch`] for a length from the stack.
    pub fn span(&mut self, offset: &U256, length: &U256) -> Result<Span, Exit> {
        if length.is_zero() {
            return Ok(Span {
                start: 0,
                length: 0,
            });
        }
        let (start, length) = (saturate(offset), saturate(length));
        self.grow(start.checked_add(length).ok_or(Exit::Halt)?)?;
        Ok(Span {
            start: start as usize,
            length: length as usize,
        })
    }

    #[inline(never)]
    fn grow(&mut self, end: u64) -> Step {
        if end <= self.memory.len() as u64 {
            return Ok(());
        }
        let words = end.div_ceil(32);
        let price = gas::memory(words) - gas::memory(self.memory.len() as u64 / 32);
        self.gas
            .charge(u64::try_from(price).map_err(|_| Exit::Halt)?)?;
        if end > MAX_MEMORY {
            return Err(Exit::Refuse);
        }
        self.memory.resize(words as usize * 32, 0);
        Ok(())
    }

    /// Charges a price per word of 32 bytes.
    pub fn charge_words(&mut self, length: &U256, price: u64) -> Step {
        let words = saturate(length).div_ceil(32);
        self.gas.charge(words.checked_mul(price).ok_or(Exit::Halt)?)
    }

    /// Empties the frame but keeps its buffers, because a contract cannot free memory.
    pub fn clear(&mut self) {
        self.position = 0;
        self.stack.clear();
        self.memory.clear();
        self.input.clear();
        self.returned.clear();
    }
}

/// Copies from `source`, which is followed by zeros, to a part of memory.
pub fn copy(memory: &mut [u8], target: Span, source: &[u8], offset: &U256) {
    let target = &mut memory[target.range()];
    let start = (saturate(offset).min(source.len() as u64)) as usize;
    let available = &source[start..];
    let copied = available.len().min(target.len());
    target[..copied].copy_from_slice(&available[..copied]);
    target[copied..].fill(0);
}
