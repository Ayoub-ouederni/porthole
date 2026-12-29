//! What the contract that runs Ethereum code takes and returns.

use crate::{Block, Update};
use soroban_sdk::{
    contractclient, contracterror, contractevent, contracttype, Bytes, BytesN, Env, Vec,
};

/// A question to an Ethereum contract, the same as in the JSON-RPC method `eth_call`.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Call {
    /// `msg.sender`. The zero address unless the question depends on who asks.
    pub from: BytesN<20>,
    pub to: BytesN<20>,
    pub data: Bytes,
    /// Gas limit. Gas costs nothing here, but Ethereum code can see how much is left.
    pub gas: u64,
}

/// Everything the called code reads, in no particular order. The contract looks each item up by
/// its hash, so a changed, missing or superfluous item can never change an answer.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Proof {
    /// Nodes of the state trie and the storage tries. Each one once, even if several paths share it.
    pub nodes: Vec<Bytes>,
    /// Code of the contracts that are not in `stored_codes`.
    pub codes: Vec<Bytes>,
    /// Keccak-256 of codes that `store_code` saved earlier.
    pub stored_codes: Vec<BytesN<32>>,
}

#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Outcome {
    /// The call succeeded and `Answer::data` is what it returned.
    Returned = 0,
    /// The Ethereum contract refused with `revert`; `Answer::data` is its reason.
    Reverted = 1,
    /// Ethereum itself stopped the call, for example because it ran out of gas.
    Halted = 2,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Answer {
    pub outcome: Outcome,
    pub data: Bytes,
    pub block: u64,
    pub timestamp: u64,
    pub gas_used: u64,
}

/// Published right before `AccountNotProven`, `StorageNotProven` and `CodeNotProven`, so that
/// whoever builds the proof learns from the simulation what to add.
#[contractevent]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Missing {
    #[topic]
    pub account: BytesN<20>,
    pub slot: Option<BytesN<32>>,
    /// Hash of the code or of the trie node that was not supplied.
    pub hash: BytesN<32>,
}

#[contractclient(name = "PortholeClient")]
pub trait Porthole {
    /// Runs `call` on the state of `block`, or of the newest known block if `block` is 0.
    /// Refuses a state older than `max_age` seconds.
    fn call(
        env: Env,
        block: u64,
        call: Call,
        proof: Proof,
        max_age: u64,
    ) -> Result<Answer, PortholeError>;
    /// Brings the light client up to date first, then does the same as `call`. Say which block the
    /// proof is about: if somebody else updates the client at the same moment, it is no longer the
    /// newest one.
    fn update_and_call(
        env: Env,
        updates: Vec<Update>,
        block: u64,
        call: Call,
        proof: Proof,
        max_age: u64,
    ) -> Result<Answer, PortholeError>;
    /// Saves a contract's code under its hash, so later proofs need not contain it.
    fn store_code(env: Env, code: Bytes) -> BytesN<32>;
    fn has_code(env: Env, hash: BytesN<32>) -> bool;
    /// The newest block the light client knows.
    fn latest(env: Env) -> Block;
    /// Which chain this is about: 1 for Ethereum, 11155111 for Sepolia.
    fn chain_id(env: Env) -> u64;
}

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PortholeError {
    /// The light client does not know this block.
    UnknownBlock = 101,
    /// The state is older than the caller accepts.
    StateTooOld = 102,
    /// None of the nodes hashes to the state root of the block.
    WrongStateRoot = 103,
    /// A node on the way to an account is missing or was changed.
    AccountNotProven = 104,
    /// A node on the way to a storage slot is missing or was changed.
    StorageNotProven = 105,
    /// The code of a contract is missing or was changed.
    CodeNotProven = 106,
    /// A node has the right hash but is not a valid trie node.
    MalformedNode = 107,
    /// `store_code` was never called for a hash in `stored_codes`.
    CodeNotStored = 108,
    /// The code uses an instruction Porthole does not run. It refuses rather than guess.
    UnsupportedInstruction = 109,
    /// The code calls an Ethereum precompile with input Porthole does not handle.
    UnsupportedPrecompile = 110,
    /// The code needs more memory than a Stellar transaction has.
    TooMuchMemory = 111,
}
