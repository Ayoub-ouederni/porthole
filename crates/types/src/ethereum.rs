//! What the light client contract takes and returns.

use soroban_sdk::{contractclient, contracterror, contracttype, Bytes, BytesN, Env, Vec};

/// Where a fork keeps the fields a light client needs, as SSZ generalized indices.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Fork {
    /// Signed by validators as part of every message, so a signature tells which fork it is from.
    pub version: BytesN<4>,
    /// `finalized_checkpoint.root` in `BeaconState`.
    pub finalized_root: u32,
    /// `current_sync_committee` in `BeaconState`.
    pub current_committee: u32,
    /// `next_sync_committee` in `BeaconState`.
    pub next_committee: u32,
    /// Execution block hash in `BeaconBlockBody`.
    pub block_hash: u32,
}

/// Fixed at deployment. Nobody can change it afterwards.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    /// Chain id on the execution layer: 1 for Ethereum, 11155111 for Sepolia.
    pub chain_id: u64,
    pub genesis_time: u64,
    pub genesis_validators_root: BytesN<32>,
    /// Oldest first. No dates: signatures show when a fork has started.
    pub forks: Vec<Fork>,
    /// After this many seconds without a newer block the client stops for good, because the keys
    /// of a committee that old may have leaked.
    pub max_age: u64,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BeaconHeader {
    pub slot: u64,
    pub proposer_index: u64,
    pub parent_root: BytesN<32>,
    pub state_root: BytesN<32>,
    pub body_root: BytesN<32>,
}

/// Ties an execution block to a beacon block.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExecutionProof {
    /// RLP of the execution block header.
    pub header: Bytes,
    /// Sibling hashes from the block hash up to `body_root`, deepest first.
    pub branch: Bytes,
    /// Position in `Config::forks` of the fork the beacon block belongs to.
    pub fork: u32,
}

/// What the client keeps of a sync committee. Nearly all of its 512 members sign, so subtracting
/// the few absent keys from the sum is enough and the other keys never have to be sent.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Committee {
    /// SSZ root of the 512 public keys.
    pub keys_root: BytesN<32>,
    /// Sum of the 512 public keys, uncompressed.
    pub aggregate: BytesN<96>,
}

#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommitteeProof {
    pub committee: Committee,
    /// Sibling hashes from the committee up to the `BeaconState` root, deepest first.
    pub branch: Bytes,
}

/// A committee member that did not sign.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AbsentKey {
    /// Uncompressed.
    pub key: BytesN<96>,
    /// Sibling hashes up to `Committee::keys_root`, deepest first.
    pub branch: BytesN<288>,
}

/// The block an instance starts from. Whoever deploys the contract vouches for it; anyone can
/// compare it with any Ethereum node.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Checkpoint {
    pub header: BeaconHeader,
    pub execution: ExecutionProof,
    pub committee: CommitteeProof,
}

/// A newer finalized block with the committee's signature.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Update {
    /// The header that was signed.
    pub attested: BeaconHeader,
    /// Position in `Config::forks` of the fork `attested` belongs to.
    pub attested_fork: u32,
    /// The header that is finalized according to the state of `attested`.
    pub finalized: BeaconHeader,
    pub finality_branch: Bytes,
    pub execution: ExecutionProof,
    /// One bit per committee member, set if the member signed.
    pub participation: BytesN<64>,
    /// The members whose bit is not set, in committee order.
    pub absent: Vec<AbsentKey>,
    /// Aggregate signature, uncompressed.
    pub signature: BytesN<192>,
    pub signature_slot: u64,
    /// Position in `Config::forks` of the fork the signature was made under.
    pub signature_fork: u32,
    /// The committee of the period after that of `attested`, or nothing. At least one update per
    /// period (27 hours) must have it. A list because the SDK's test tools cannot convert an optional struct.
    pub next_committee: Vec<CommitteeProof>,
}

/// Which version of the Ethereum virtual machine a block runs. Its header tells.
#[contracttype]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Rules {
    Osaka = 0,
    /// The execution half of the Glamsterdam upgrade.
    Amsterdam = 1,
}

/// A finalized execution block: everything Ethereum code can ask about the block it runs in.
#[contracttype]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Block {
    pub number: u64,
    pub hash: BytesN<32>,
    pub state_root: BytesN<32>,
    pub timestamp: u64,
    pub fee_recipient: BytesN<20>,
    pub gas_limit: u64,
    pub base_fee: u128,
    pub prev_randao: BytesN<32>,
    pub rules: Rules,
    /// Zero before Amsterdam.
    pub slot_number: u64,
    /// Slot of the beacon block that made this block final.
    pub beacon_slot: u64,
    /// How many of the 512 committee members signed. Zero for the checkpoint.
    pub signers: u32,
}

#[contractclient(name = "EthereumClient")]
pub trait Ethereum {
    /// Applies updates in order and returns the newest block. Updates that bring nothing new are
    /// skipped, so it does not matter if somebody else was faster.
    fn update(env: Env, updates: Vec<Update>) -> Result<Block, EthereumError>;
    /// The newest finalized block this client knows.
    fn latest(env: Env) -> Block;
    /// A block accepted during the last day.
    fn block(env: Env, number: u64) -> Option<Block>;
    /// The sync periods (`slot / 8192`) whose committees the client knows: one, or two in a row.
    fn committees(env: Env) -> Vec<u64>;
    fn config(env: Env) -> Config;
}

#[contracterror]
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum EthereumError {
    InvalidConfig = 1,
    /// Nothing newer arrived for longer than `Config::max_age`. This client has stopped for good.
    ClientExpired = 2,
    /// The slots of an update are out of order, or in the future.
    SlotsOutOfOrder = 3,
    /// The update names a fork that does not fit its slot or its signature.
    WrongFork = 4,
    /// The client does not know the committee that signed. Updates of the periods between are
    /// missing.
    UnknownCommittee = 5,
    /// Fewer than two thirds of the committee signed.
    NotEnoughSigners = 6,
    /// The signature does not match the header and the keys.
    BadSignature = 7,
    /// An absent member's key is not the one in the committee.
    BadAbsentKey = 8,
    /// The state of the signed header does not say that the other header is finalized.
    BadFinalityProof = 9,
    /// The committee is not the one in the state of the header.
    BadCommitteeProof = 10,
    /// The execution header is not the one in the beacon block.
    BadExecutionProof = 11,
    /// No block of the update's period is final, so the committee it shows might still change. The
    /// client takes it only if the newest header it relies on is more than a period old.
    CommitteeNotFinal = 12,
    /// The execution header has a shape this client does not know, so its rules are unknown.
    UnknownRules = 13,
}
