//! Ethereum's RLP encoding and Merkle-Patricia tries, for reading proofs inside a contract.
//!
//! Nothing here hashes or allocates. Callers supply a [`trie::NodeSource`] that finds nodes by
//! their Keccak-256, so whatever a lookup returns is what Ethereum committed to.
#![no_std]
#![forbid(unsafe_code)]

pub mod account;
pub mod rlp;
pub mod trie;

pub type Hash = [u8; 32];
