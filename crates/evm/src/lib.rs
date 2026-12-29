//! Ethereum's virtual machine, for answering `eth_call` inside another blockchain's contract.
//!
//! It runs every instruction and counts gas exactly, under the rules in force before (Osaka) and
//! after (Amsterdam) the Glamsterdam upgrade. Written from Ethereum's executable specification,
//! <https://github.com/ethereum/execution-specs>, and checked against its official tests.
//!
//! The crate knows nothing about where data comes from. A [`Host`] supplies accounts, storage,
//! code and hashing; if it cannot, the run ends with a [`Refusal`] and never with a guess.
#![no_std]
#![forbid(unsafe_code)]

extern crate alloc;

mod calls;
mod code;
mod frame;
mod gas;
mod instructions;
mod machine;
pub mod precompiles;
mod state;
pub mod table;
mod words;

pub use code::Code;
pub use machine::Evm;
pub use ruint::aliases::U256;
pub use state::AccountState;

use alloc::rc::Rc;
use alloc::vec::Vec;

pub type Address = [u8; 20];
pub type Hash = [u8; 32];

/// The Ethereum upgrade whose rules apply.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rules {
    /// Fusaka, active on mainnet since December 2025.
    Osaka,
    /// Glamsterdam.
    Amsterdam,
}

/// An account as it was before the call. The default is an account that does not exist.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Account {
    pub nonce: u64,
    pub balance: U256,
    pub storage_root: Hash,
    pub code_hash: Hash,
}

impl Default for Account {
    fn default() -> Self {
        Account {
            nonce: 0,
            balance: U256::ZERO,
            storage_root: [0; 32],
            code_hash: code::EMPTY_CODE,
        }
    }
}

/// Where the machine gets Ethereum's state and its expensive functions.
pub trait Host: 'static {
    type Error;

    /// Runs whole transactions instead of `eth_call`: applies access lists and authorizations and
    /// records logs. Off in contracts, where that code disappears; on in the official tests.
    const TRANSACTIONS: bool = false;

    fn account(&mut self, address: &Address) -> Result<Account, Self::Error>;
    /// Value of a slot in the storage trie with this root.
    fn storage(&mut self, address: &Address, root: &Hash, slot: &U256)
        -> Result<U256, Self::Error>;
    /// Never asked for the empty code.
    fn code(&mut self, address: &Address, hash: &Hash) -> Result<Rc<Code>, Self::Error>;
    /// Hash of one of the 256 blocks before the current one.
    fn block_hash(&mut self, number: u64) -> Result<Hash, Self::Error>;
    fn keccak256(&mut self, data: &[u8]) -> Hash;
    fn sha256(&mut self, data: &[u8]) -> Hash;
    /// Runs one of the [`precompiles`] whose gas is already paid. `None` means that it fails.
    fn precompile(&mut self, id: u16, input: &[u8]) -> Result<Option<Vec<u8>>, Self::Error>;
}

/// What code can read about the block it runs in.
#[derive(Clone, Debug)]
pub struct Environment {
    pub rules: Rules,
    pub chain_id: u64,
    pub number: u64,
    pub timestamp: u64,
    pub fee_recipient: Address,
    pub gas_limit: u64,
    pub base_fee: U256,
    pub prev_randao: Hash,
    pub slot_number: u64,
    /// `None` refuses code that asks for it.
    pub blob_base_fee: Option<U256>,
}

#[derive(Clone, Debug, Default)]
pub struct Message {
    pub from: Address,
    /// `None` creates a contract from `data`.
    pub to: Option<Address>,
    pub value: U256,
    pub data: Vec<u8>,
    pub gas: u64,
    pub gas_price: U256,
    pub blob_hashes: Vec<Hash>,
    /// Only used if [`Host::TRANSACTIONS`] is set, like `authorizations`.
    pub access_list: Vec<(Address, Vec<Hash>)>,
    pub authorizations: Vec<Authorization>,
}

/// An EIP-7702 authorization whose signature was already checked.
#[derive(Clone, Debug)]
pub struct Authorization {
    /// `None` if the signature or the chain is wrong.
    pub authority: Option<Address>,
    pub delegate: Address,
    pub nonce: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Log {
    pub address: Address,
    pub topics: Vec<Hash>,
    pub data: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    Returned,
    Reverted,
    /// Out of gas, an invalid instruction, or another reason for which Ethereum stops code.
    Halted,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Output {
    pub outcome: Outcome,
    pub data: Vec<u8>,
    /// What a transaction with this call would pay for, after refunds.
    pub gas_used: u64,
}

/// Why there is no answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refusal<E> {
    /// The host could not supply something.
    Host(E),
    /// `BLOBBASEFEE` without a known value.
    BlobBaseFee,
    TooMuchMemory,
}
