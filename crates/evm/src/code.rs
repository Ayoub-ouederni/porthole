use crate::{Address, Hash};
use alloc::vec;
use alloc::vec::Vec;

/// Keccak-256 of no bytes: the code hash of accounts without code.
pub(crate) const EMPTY_CODE: Hash = [
    0xc5, 0xd2, 0x46, 0x01, 0x86, 0xf7, 0x23, 0x3c, 0x92, 0x7e, 0x7d, 0xb2, 0xdc, 0xc7, 0x03, 0xc0,
    0xe5, 0x00, 0xb6, 0x53, 0xca, 0x82, 0x27, 0x3b, 0x7b, 0xfa, 0xd8, 0x04, 0x5d, 0x85, 0xa4, 0x70,
];

/// EIP-7702: an account with the code `0xef0100 || address` runs the code of `address`.
pub(crate) const DELEGATION_PREFIX: [u8; 3] = [0xef, 0x01, 0x00];

/// Zeros after the code. With them `PUSH32` as the last instruction needs no special case: its
/// operand is 32 zeros, and the instruction after it is `STOP`.
const PADDING: usize = 33;

/// Code that is ready to run.
#[derive(Debug, Default)]
pub struct Code {
    padded: Vec<u8>,
    length: usize,
    /// One bit per byte of code: whether it is a `JUMPDEST` and not the operand of a `PUSH`.
    jump_targets: Vec<u8>,
}

impl Code {
    pub fn new(bytes: Vec<u8>) -> Self {
        let jump_targets = Self::find_jump_targets(&bytes);
        Self::with_jump_targets(bytes, jump_targets)
    }

    /// Skips the search. `jump_targets` must come from [`Self::find_jump_targets`].
    pub fn with_jump_targets(mut bytes: Vec<u8>, jump_targets: Vec<u8>) -> Self {
        let length = bytes.len();
        bytes.resize(length + PADDING, 0);
        Code {
            padded: bytes,
            length,
            jump_targets,
        }
    }

    pub fn find_jump_targets(bytes: &[u8]) -> Vec<u8> {
        let mut targets = vec![0; bytes.len().div_ceil(8)];
        let mut position = 0;
        while position < bytes.len() {
            let instruction = bytes[position];
            if instruction == 0x5b {
                targets[position / 8] |= 1 << (position % 8);
            }
            position += match instruction {
                0x60..=0x7f => instruction as usize - 0x5e,
                _ => 1,
            };
        }
        targets
    }

    pub fn bytes(&self) -> &[u8] {
        &self.padded[..self.length]
    }

    #[inline(always)]
    pub(crate) fn padded(&self) -> &[u8] {
        &self.padded
    }

    #[inline(always)]
    pub fn is_jump_target(&self, position: usize) -> bool {
        match self.jump_targets.get(position / 8) {
            Some(bits) => bits >> (position % 8) & 1 != 0,
            None => false,
        }
    }

    pub(crate) fn delegate(&self) -> Option<Address> {
        self.bytes()
            .strip_prefix(&DELEGATION_PREFIX)
            .and_then(|address| address.try_into().ok())
    }
}
