//! Accounts as stored in the state trie.

use crate::rlp::{Items, Malformed};
use crate::{rlp, Hash};

/// Keccak-256 of no bytes: the code hash of accounts without code.
pub const EMPTY_CODE: Hash = [
    0xc5, 0xd2, 0x46, 0x01, 0x86, 0xf7, 0x23, 0x3c, 0x92, 0x7e, 0x7d, 0xb2, 0xdc, 0xc7, 0x03, 0xc0,
    0xe5, 0x00, 0xb6, 0x53, 0xca, 0x82, 0x27, 0x3b, 0x7b, 0xfa, 0xd8, 0x04, 0x5d, 0x85, 0xa4, 0x70,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Account {
    pub nonce: u64,
    /// Big endian.
    pub balance: [u8; 32],
    pub storage_root: Hash,
    pub code_hash: Hash,
}

impl Account {
    pub fn decode(bytes: &[u8]) -> Result<Self, Malformed> {
        let mut fields = Items(rlp::list(bytes)?);
        let account = Account {
            nonce: fields.take()?.u64()?,
            balance: fields.take()?.integer()?,
            storage_root: fields.take()?.fixed()?,
            code_hash: fields.take()?.fixed()?,
        };
        if fields.is_empty() {
            Ok(account)
        } else {
            Err(Malformed)
        }
    }
}
