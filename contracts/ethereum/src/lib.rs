//! Ethereum light client for Stellar.
//!
//! It follows Ethereum's sync committee as the light client sync protocol describes
//! (`ethereum/consensus-specs` v1.7.3, `specs/altair/light-client/sync-protocol.md` with its
//! Capella, Electra and Gloas changes) and keeps the execution blocks it proves final. Nobody
//! administers or upgrades it: the deployer vouches for the configuration and the checkpoint.
//!
//! **If Ethereum stops finalizing**, no newer block can be proven, but committees go on changing
//! every period. Once the newest header the client relies on is more than a period old, it
//! therefore learns the next committee from a header that is signed but not final, as the
//! protocol's `process_light_client_store_force_update` does, and carries on when finality
//! returns. It never calls such a header final: `latest` and `block` only return blocks that
//! Ethereum finalized.
//!
//! The protocol takes any number of signatures for this. Here it is two thirds, as always: a client
//! that stops is better than one that a few members can lead astray. So a whole period in which no
//! header has that many signatures stops the client for good.
#![no_std]

mod bls;
mod execution;
mod forks;
mod ssz;

use forks::{Boundary, Claim, Forks, Signed};
use porthole_types::{
    BeaconHeader, Block, Checkpoint, Committee, CommitteeProof, Config, Ethereum,
    EthereumError as Error, Update,
};
use soroban_sdk::{contract, contractevent, contractimpl, contracttype, BytesN, Env, Vec};

const SECONDS_PER_SLOT: u64 = 12;
const SLOTS_PER_EPOCH: u64 = 32;
const EPOCHS_PER_PERIOD: u64 = 256;
const SLOTS_PER_PERIOD: u64 = SLOTS_PER_EPOCH * EPOCHS_PER_PERIOD;
/// How many slots old the newest header the client relies on must be before one that is not final
/// may show the next committee: the protocol's `UPDATE_TIMEOUT`.
const UPDATE_TIMEOUT: u64 = SLOTS_PER_PERIOD;
/// Stellar closes a ledger about every five seconds.
const LEDGER_SECONDS: u64 = 5;
/// Slots a signature may seem ahead. A simulation runs on the last closed ledger, whose time can
/// be seconds behind the slot in which a fresh update was signed.
const CLOCK_SLACK: u64 = 1;
/// Accepted blocks stay readable for a day.
const BLOCK_TTL: u32 = (24 * 60 * 60 / LEDGER_SECONDS) as u32;

#[contracttype]
#[derive(Clone)]
enum Key {
    Config,
    Latest,
    Anchor,
    Bounds,
    Committee(u64),
    Block(u64),
}

/// A newer execution block is final.
#[contractevent]
pub struct Finalized {
    #[topic]
    pub number: u64,
    pub hash: BytesN<32>,
    pub beacon_slot: u64,
    pub signers: u32,
}

/// The client knows the committee of `period`.
#[contractevent]
pub struct CommitteeLearned {
    #[topic]
    pub period: u64,
}

/// The first signature under `fork`: it had started by `epoch`.
#[contractevent]
pub struct ForkSeen {
    #[topic]
    pub fork: u32,
    pub epoch: u64,
}

#[contract]
pub struct LightClient;

#[contractimpl]
impl LightClient {
    /// Starts from `checkpoint`, which the deployer vouches for. Its proofs are checked all the
    /// same, so that a mistake shows now rather than at the first update.
    pub fn __constructor(env: Env, config: Config, checkpoint: Checkpoint) -> Result<(), Error> {
        let mut forks = Forks::new(&config)?;
        let header = &checkpoint.header;
        let fork = checkpoint.execution.fork;
        let layout = forks.layout(fork)?;
        let clock = Clock::new(&env, &config);
        if header.slot > clock.slot {
            return Err(Error::SlotsOutOfOrder);
        }
        if clock.expired(header.slot, config.max_age) {
            return Err(Error::ClientExpired);
        }
        let committee = proven_committee(
            &env,
            &checkpoint.committee,
            layout.current_committee,
            &header.state_root,
        )?;
        let block = execution::prove(
            &env,
            &checkpoint.execution,
            layout.block_hash,
            &header.body_root.to_array(),
        )?;
        forks.start(fork, header.slot / SLOTS_PER_EPOCH)?;

        let store = Store::new(&env, &config);
        env.storage().instance().set(&Key::Config, &config);
        store.set_committee(period(header.slot), &committee);
        let block = store.finalize(block, header, 0);
        store.save(&block, header.slot, &forks);
        Ok(())
    }
}

#[contractimpl]
impl Ethereum for LightClient {
    fn update(env: Env, updates: Vec<Update>) -> Result<Block, Error> {
        let mut client = Client::load(env)?;
        for update in updates.iter() {
            client.apply(&update)?;
        }
        client.save();
        Ok(client.latest)
    }

    fn latest(env: Env) -> Block {
        Store::latest(&env)
    }

    fn block(env: Env, number: u64) -> Option<Block> {
        env.storage().temporary().get(&Key::Block(number))
    }

    fn committees(env: Env) -> Vec<u64> {
        let first = period(Store::anchor(&env));
        let mut periods = Vec::from_array(&env, [first]);
        if env.storage().persistent().has(&Key::Committee(first + 1)) {
            periods.push_back(first + 1);
        }
        periods
    }

    fn config(env: Env) -> Config {
        Store::config(&env)
    }
}

fn period(slot: u64) -> u64 {
    slot / SLOTS_PER_PERIOD
}

/// `proof.committee`, if it is the committee at `gindex` in the state with `state_root`.
fn proven_committee(
    env: &Env,
    proof: &CommitteeProof,
    gindex: u32,
    state_root: &BytesN<32>,
) -> Result<Committee, Error> {
    let root = bls::committee_root(env, &proof.committee).ok_or(Error::BadCommitteeProof)?;
    if ssz::proves(env, root, &proof.branch, gindex, &state_root.to_array()) {
        Ok(proof.committee.clone())
    } else {
        Err(Error::BadCommitteeProof)
    }
}

/// The next committee of an update, which is a list of at most one.
fn next_committee(update: &Update) -> Result<Option<CommitteeProof>, Error> {
    match update.next_committee.len() {
        0 => Ok(None),
        1 => Ok(update.next_committee.first()),
        _ => Err(Error::BadCommitteeProof),
    }
}

/// Ethereum's time, as the Stellar ledger sees it.
struct Clock {
    time: u64,
    genesis_time: u64,
    slot: u64,
}

impl Clock {
    fn new(env: &Env, config: &Config) -> Self {
        let time = env.ledger().timestamp();
        let slot = time.saturating_sub(config.genesis_time) / SECONDS_PER_SLOT;
        Clock {
            time,
            genesis_time: config.genesis_time,
            slot,
        }
    }

    /// The latest slot anybody can have signed in, given that the ledger may lag.
    fn latest_signature(&self) -> u64 {
        self.slot + CLOCK_SLACK
    }

    /// Whether more than `max_age` seconds have passed since `slot` began.
    fn expired(&self, slot: u64, max_age: u64) -> bool {
        let start = self
            .genesis_time
            .saturating_add(slot.saturating_mul(SECONDS_PER_SLOT));
        self.time > start.saturating_add(max_age)
    }
}

/// Where the client keeps what it knows, and for how long.
struct Store {
    env: Env,
    /// Ledgers a committee must live: until the client has moved two periods on or has expired.
    committee_ttl: u32,
}

impl Store {
    fn new(env: &Env, config: &Config) -> Self {
        let seconds = config
            .max_age
            .saturating_add(2 * SLOTS_PER_PERIOD * SECONDS_PER_SLOT);
        let committee_ttl = (seconds / LEDGER_SECONDS).min(u32::MAX as u64) as u32;
        Store {
            env: env.clone(),
            committee_ttl,
        }
    }

    fn config(env: &Env) -> Config {
        env.storage().instance().get(&Key::Config).unwrap()
    }

    fn latest(env: &Env) -> Block {
        env.storage().instance().get(&Key::Latest).unwrap()
    }

    fn anchor(env: &Env) -> u64 {
        env.storage().instance().get(&Key::Anchor).unwrap()
    }

    fn bounds(env: &Env) -> Vec<Boundary> {
        env.storage().instance().get(&Key::Bounds).unwrap()
    }

    fn committee(&self, period: u64) -> Option<Committee> {
        self.env.storage().persistent().get(&Key::Committee(period))
    }

    fn set_committee(&self, period: u64, committee: &Committee) {
        let persistent = self.env.storage().persistent();
        let key = Key::Committee(period);
        persistent.set(&key, committee);
        persistent.extend_ttl(&key, self.committee_ttl, self.committee_ttl);
        CommitteeLearned { period }.publish(&self.env);
    }

    fn remove_committee(&self, period: u64) {
        self.env
            .storage()
            .persistent()
            .remove(&Key::Committee(period));
    }

    /// Keeps `block` for a day as the block of the finalized beacon header.
    fn finalize(&self, mut block: Block, header: &BeaconHeader, signers: u32) -> Block {
        block.beacon_slot = header.slot;
        block.signers = signers;
        let temporary = self.env.storage().temporary();
        let key = Key::Block(block.number);
        temporary.set(&key, &block);
        temporary.extend_ttl(&key, BLOCK_TTL, BLOCK_TTL);
        Finalized {
            number: block.number,
            hash: block.hash.clone(),
            beacon_slot: block.beacon_slot,
            signers,
        }
        .publish(&self.env);
        block
    }

    /// Writes the instance and keeps it alive as long as the committees. The code is left to
    /// anyone's `extend`, so that updaters do not pay its rent.
    fn save(&self, latest: &Block, anchor: u64, forks: &Forks) {
        let instance = self.env.storage().instance();
        instance.set(&Key::Latest, latest);
        instance.set(&Key::Anchor, &anchor);
        instance.set(&Key::Bounds, &Vec::from_slice(&self.env, forks.bounds()));
        self.env.deployer().extend_ttl_for_contract_instance(
            self.env.current_contract_address(),
            self.committee_ttl / 2,
            self.committee_ttl,
        );
    }
}

/// A committee as far as this call knows it.
#[derive(Clone)]
enum Cached {
    Unread,
    Known(Committee),
    Absent,
}

/// The client during one call to `update`. Storage is read when needed and written as soon as
/// something is proven; a failed update fails the whole call, which undoes the writes.
struct Client {
    env: Env,
    config: Config,
    clock: Clock,
    forks: Forks,
    store: Store,
    latest: Block,
    /// Slot of the newest header the client relies on: that of `latest`, or a later one that
    /// showed a committee while Ethereum did not finalize.
    anchor: u64,
    /// Period of `anchor`, whose committee the client always knows.
    period: u64,
    current: Cached,
    next: Cached,
    changed: bool,
}

impl Client {
    fn load(env: Env) -> Result<Self, Error> {
        let config = Store::config(&env);
        let latest = Store::latest(&env);
        let clock = Clock::new(&env, &config);
        if clock.expired(latest.beacon_slot, config.max_age) {
            return Err(Error::ClientExpired);
        }
        let forks = Forks::new(&config)?.with_bounds(&Store::bounds(&env));
        let store = Store::new(&env, &config);
        let anchor = Store::anchor(&env);
        Ok(Client {
            env,
            config,
            clock,
            forks,
            store,
            latest,
            anchor,
            period: period(anchor),
            current: Cached::Unread,
            next: Cached::Unread,
            changed: false,
        })
    }

    fn committee(&mut self, period: u64) -> Option<Committee> {
        let cached = if period == self.period {
            &mut self.current
        } else if period == self.period + 1 {
            &mut self.next
        } else {
            return None;
        };
        if let Cached::Unread = cached {
            *cached = match self.store.committee(period) {
                Some(committee) => Cached::Known(committee),
                None => Cached::Absent,
            };
        }
        match cached {
            Cached::Known(committee) => Some(committee.clone()),
            _ => None,
        }
    }

    /// Period of the newest committee the client knows.
    fn newest_committee(&mut self) -> u64 {
        self.period + self.committee(self.period + 1).is_some() as u64
    }

    /// Applies `update` if it brings a newer finalized block or the next committee, and skips it
    /// otherwise before any costly check, since somebody else may have been faster.
    fn apply(&mut self, update: &Update) -> Result<(), Error> {
        let next_proof = next_committee(update)?;
        let attested = &update.attested;
        let finalized = &update.finalized;
        let attested_period = period(attested.slot);
        let finalized_period = period(finalized.slot);
        let newer = finalized.slot > self.latest.beacon_slot;
        let teaches = next_proof.is_some() && attested_period == self.newest_committee();
        if !newer && !teaches {
            return Ok(());
        }

        if !(update.signature_slot > attested.slot && attested.slot >= finalized.slot)
            || update.signature_slot > self.clock.latest_signature()
        {
            return Err(Error::SlotsOutOfOrder);
        }
        let signature_period = period(update.signature_slot);
        let committee = self
            .committee(signature_period)
            .ok_or(Error::UnknownCommittee)?;
        let forks = self.forks.admit(
            &Claim {
                signature: update.signature_fork,
                attested: update.attested_fork,
                finalized: update.execution.fork,
            },
            &Signed {
                fork: update.signature_fork,
                header_epoch: attested.slot / SLOTS_PER_EPOCH,
                by_epoch: (self.clock.latest_signature() / SLOTS_PER_EPOCH)
                    .min((signature_period + 1) * EPOCHS_PER_PERIOD - 1),
            },
            attested.slot / SLOTS_PER_EPOCH,
            finalized.slot / SLOTS_PER_EPOCH,
        )?;
        let attested_layout = forks.layout(update.attested_fork)?;
        // A committee is fixed when the period before it begins. Once a block of that period is
        // final, no reorganization can change it.
        let committee_final = attested_period == finalized_period;
        let overdue = self.clock.slot > self.anchor.max(finalized.slot) + UPDATE_TIMEOUT;
        if next_proof.is_some() && !committee_final && !overdue {
            return Err(Error::CommitteeNotFinal);
        }

        let env = self.env.clone();
        let state_root = attested.state_root.to_array();
        let finalized_root = ssz::header_root(&env, finalized);
        if !ssz::proves(
            &env,
            finalized_root,
            &update.finality_branch,
            attested_layout.finalized_root,
            &state_root,
        ) {
            return Err(Error::BadFinalityProof);
        }
        let next = match next_proof {
            Some(proof) => {
                let next = proven_committee(
                    &env,
                    &proof,
                    attested_layout.next_committee,
                    &attested.state_root,
                )?;
                if self
                    .committee(attested_period + 1)
                    .is_some_and(|known| known != next)
                {
                    return Err(Error::BadCommitteeProof);
                }
                Some(next)
            }
            None => None,
        };
        let block = execution::prove(
            &env,
            &update.execution,
            forks.layout(update.execution.fork)?.block_hash,
            &finalized.body_root.to_array(),
        )?;
        let signing_root = ssz::signing_root(
            &env,
            &ssz::header_root(&env, attested),
            &forks.layout(update.signature_fork)?.version,
            &self.config.genesis_validators_root.to_array(),
        );
        let signers = bls::verify(
            &env,
            &committee,
            &update.participation,
            &update.absent,
            &signing_root,
            &update.signature,
        )?;

        for (fork, epoch) in self.forks.first_seen(&forks) {
            ForkSeen { fork, epoch }.publish(&env);
        }
        self.forks = forks;
        if newer {
            if finalized_period > self.period {
                self.rotate();
            }
            self.latest = self.store.finalize(block, finalized, signers);
            self.anchor = self.anchor.max(finalized.slot);
        }
        if let Some(next) = next.filter(|_| teaches) {
            if attested_period > self.period {
                self.rotate();
            }
            if !committee_final {
                self.anchor = self.anchor.max(attested.slot);
            }
            self.store.set_committee(self.period + 1, &next);
            self.next = Cached::Known(next);
        }
        self.changed = true;
        Ok(())
    }

    /// Moves to the next period. The committee of the old one can never verify anything again.
    fn rotate(&mut self) {
        self.store.remove_committee(self.period);
        self.period += 1;
        self.current = self.next.clone();
        self.next = Cached::Absent;
    }

    fn save(&self) {
        if self.changed {
            self.store.save(&self.latest, self.anchor, &self.forks);
        }
    }
}
