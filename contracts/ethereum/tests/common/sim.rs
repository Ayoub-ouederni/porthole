//! A small beacon chain made up for the tests, signed with real BLS keys. Unlike the recordings,
//! it can fork whenever a test wants, sign with exactly as many members as a test wants, and
//! skip ahead by days. Hashing is done here with the `sha2` and `sha3` crates, not with the
//! contract's code, so the two check each other.

use porthole_types::{
    AbsentKey, BeaconHeader, Checkpoint, Committee, CommitteeProof, Config, ExecutionProof, Fork,
    Update,
};
use sha2::{Digest, Sha256};
use sha3::Keccak256;
use soroban_sdk::crypto::bls12_381::{Bls12381Fr, Bls12381G1Affine};
use soroban_sdk::{Bytes, BytesN, Env, Vec};
use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

pub const SLOTS_PER_EPOCH: u64 = 32;
pub const SLOTS_PER_PERIOD: u64 = 8192;
pub const GENESIS_TIME: u64 = 1_700_000_000;
pub const OLD_VERSION: [u8; 4] = [0x16, 0, 0, 0];
pub const NEW_VERSION: [u8; 4] = [0x17, 0, 0, 0];
/// The indices of Fulu and of Gloas.
pub const OLD: [u32; 4] = [169, 86, 87, 812];
pub const NEW: [u32; 4] = [735, 2945, 2946, 2856];
const DST: &[u8] = b"BLS_SIG_BLS12381G2_XMD:SHA-256_SSWU_RO_POP_";
const G1: [u8; 96] = [
    0x17, 0xf1, 0xd3, 0xa7, 0x31, 0x97, 0xd7, 0x94, 0x26, 0x95, 0x63, 0x8c, 0x4f, 0xa9, 0xac, 0x0f,
    0xc3, 0x68, 0x8c, 0x4f, 0x97, 0x74, 0xb9, 0x05, 0xa1, 0x4e, 0x3a, 0x3f, 0x17, 0x1b, 0xac, 0x58,
    0x6c, 0x55, 0xe8, 0x3f, 0xf9, 0x7a, 0x1a, 0xef, 0xfb, 0x3a, 0xf0, 0x0a, 0xdb, 0x22, 0xc6, 0xbb,
    0x08, 0xb3, 0xf4, 0x81, 0xe3, 0xaa, 0xa0, 0xf1, 0xa0, 0x9e, 0x30, 0xed, 0x74, 0x1d, 0x8a, 0xe4,
    0xfc, 0xf5, 0xe0, 0x95, 0xd5, 0xd0, 0x0a, 0xf6, 0x00, 0xdb, 0x18, 0xcb, 0x2c, 0x04, 0xb3, 0xed,
    0xd0, 0x3c, 0xc7, 0x44, 0xa2, 0x88, 0x8a, 0xe4, 0x0c, 0xaa, 0x23, 0x29, 0x46, 0xc5, 0xe7, 0xe1,
];
/// `(p - 1) / 2` of BLS12-381.
const HALF_P: [u8; 48] = [
    0x0d, 0x00, 0x88, 0xf5, 0x1c, 0xbf, 0xf3, 0x4d, 0x25, 0x8d, 0xd3, 0xdb, 0x21, 0xa5, 0xd6, 0x6b,
    0xb2, 0x3b, 0xa5, 0xc2, 0x79, 0xc2, 0x89, 0x5f, 0xb3, 0x98, 0x69, 0x50, 0x7b, 0x58, 0x7b, 0x12,
    0x0f, 0x55, 0xff, 0xff, 0x58, 0xa9, 0xff, 0xff, 0xdc, 0xff, 0x7f, 0xff, 0xff, 0xff, 0xd5, 0x55,
];

pub type Hash = [u8; 32];

pub fn sha(parts: &[&[u8]]) -> Hash {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(part);
    }
    hasher.finalize().into()
}

pub fn keccak(bytes: &[u8]) -> Hash {
    Keccak256::digest(bytes).into()
}

fn uint64(value: u64) -> Hash {
    let mut chunk = [0; 32];
    chunk[..8].copy_from_slice(&value.to_le_bytes());
    chunk
}

/// A complete binary tree over `leaves`, padded with zero chunks to `width`.
pub struct Tree {
    levels: std::vec::Vec<std::vec::Vec<Hash>>,
}

impl Tree {
    pub fn new(leaves: &[Hash], width: usize) -> Self {
        let mut level = leaves.to_vec();
        level.resize(width, [0; 32]);
        let mut levels = vec![level.clone()];
        while level.len() > 1 {
            level = level
                .chunks(2)
                .map(|pair| sha(&[&pair[0], &pair[1]]))
                .collect();
            levels.push(level.clone());
        }
        Tree { levels }
    }

    pub fn root(&self) -> Hash {
        self.levels.last().unwrap()[0]
    }

    pub fn branch(&self, index: usize) -> std::vec::Vec<u8> {
        self.levels[..self.levels.len() - 1]
            .iter()
            .enumerate()
            .flat_map(|(height, level)| level[(index >> height) ^ 1])
            .collect()
    }
}

pub fn header_root(header: &BeaconHeader) -> Hash {
    let leaves = [
        uint64(header.slot),
        uint64(header.proposer_index),
        header.parent_root.to_array(),
        header.state_root.to_array(),
        header.body_root.to_array(),
    ];
    Tree::new(&leaves, 8).root()
}

/// Ethereum's compressed form of a G1 point.
pub fn compress(point: &[u8; 96]) -> [u8; 48] {
    let mut compressed: [u8; 48] = point[..48].try_into().unwrap();
    compressed[0] |= if point[48..] > HALF_P[..] { 0xa0 } else { 0x80 };
    compressed
}

fn key_root(compressed: &[u8; 48]) -> Hash {
    sha(&[compressed, &[0; 16]])
}

/// A tree in which only the chosen leaves are real. The contract sees branches only, so every
/// other node may be anything; here it is a hash of the seed and its position.
pub struct Sparse {
    leaves: std::vec::Vec<(u32, Hash)>,
    seed: Hash,
}

impl Sparse {
    pub fn new(leaves: &[(u32, Hash)], seed: Hash) -> Self {
        Sparse {
            leaves: leaves.to_vec(),
            seed,
        }
    }

    fn holds(ancestor: u32, gindex: u32) -> bool {
        let below = (31 - gindex.leading_zeros()).checked_sub(31 - ancestor.leading_zeros());
        below.is_some_and(|levels| gindex >> levels == ancestor)
    }

    fn node(&self, gindex: u32) -> Hash {
        if let Some((_, leaf)) = self.leaves.iter().find(|(at, _)| *at == gindex) {
            return *leaf;
        }
        if self.leaves.iter().any(|(at, _)| Self::holds(gindex, *at)) {
            return sha(&[&self.node(gindex * 2), &self.node(gindex * 2 + 1)]);
        }
        sha(&[&self.seed, &gindex.to_le_bytes()])
    }

    pub fn root(&self) -> Hash {
        self.node(1)
    }

    pub fn branch(&self, gindex: u32) -> std::vec::Vec<u8> {
        let mut branch = vec![];
        let mut at = gindex;
        while at > 1 {
            branch.extend(self.node(at ^ 1));
            at /= 2;
        }
        branch
    }
}

fn rlp_string(bytes: &[u8]) -> std::vec::Vec<u8> {
    if bytes.len() == 1 && bytes[0] < 0x80 {
        return bytes.to_vec();
    }
    [rlp_length(0x80, bytes.len()), bytes.to_vec()].concat()
}

fn rlp_length(offset: u8, length: usize) -> std::vec::Vec<u8> {
    if length < 56 {
        return vec![offset + length as u8];
    }
    let digits: std::vec::Vec<u8> = length
        .to_be_bytes()
        .into_iter()
        .skip_while(|digit| *digit == 0)
        .collect();
    [vec![offset + 55 + digits.len() as u8], digits].concat()
}

fn rlp_integer(value: u64) -> std::vec::Vec<u8> {
    let digits: std::vec::Vec<u8> = value
        .to_be_bytes()
        .into_iter()
        .skip_while(|digit| *digit == 0)
        .collect();
    rlp_string(&digits)
}

/// An execution header of 21 fields, or of 23 with the Amsterdam fields.
pub fn execution_header(slot: u64, amsterdam: bool) -> std::vec::Vec<u8> {
    let seeded = |name: &str| sha(&[name.as_bytes(), &slot.to_le_bytes()]);
    let mut fields = vec![
        rlp_string(&seeded("parent")),
        rlp_string(&keccak(&[0xc0])),
        rlp_string(&[0xfe; 20]),
        rlp_string(&seeded("state")),
        rlp_string(&seeded("transactions")),
        rlp_string(&seeded("receipts")),
        rlp_string(&[0; 256]),
        rlp_integer(0),
        rlp_integer(1_000_000 + slot),
        rlp_integer(60_000_000),
        rlp_integer(21_000),
        rlp_integer(GENESIS_TIME + slot * 12),
        rlp_string(b"porthole test chain"),
        rlp_string(&seeded("randao")),
        rlp_string(&[0; 8]),
        rlp_integer(7 + slot % 1000),
        rlp_string(&seeded("withdrawals")),
        rlp_integer(0),
        rlp_integer(0),
        rlp_string(&seeded("beacon")),
        rlp_string(&sha(&[])),
    ];
    if amsterdam {
        fields.push(rlp_string(&keccak(&[0xc0])));
        fields.push(rlp_integer(slot));
    }
    let content = fields.concat();
    [rlp_length(0xc0, content.len()), content].concat()
}

/// The 512 members of a committee and what Ethereum commits to about them.
pub struct Members {
    secrets: std::vec::Vec<[u8; 32]>,
    pub keys: std::vec::Vec<[u8; 96]>,
    tree: Tree,
    pub aggregate: [u8; 96],
}

impl Members {
    pub fn root(&self) -> Hash {
        sha(&[&self.tree.root(), &key_root(&compress(&self.aggregate))])
    }

    pub fn committee(&self, env: &Env) -> Committee {
        Committee {
            keys_root: BytesN::from_array(env, &self.tree.root()),
            aggregate: BytesN::from_array(env, &self.aggregate),
        }
    }

    pub fn absent_key(&self, env: &Env, member: usize) -> AbsentKey {
        AbsentKey {
            key: BytesN::from_array(env, &self.keys[member]),
            branch: BytesN::from_array(env, &self.tree.branch(member).try_into().unwrap()),
        }
    }
}

/// What an update is made of: three slots, and whether it brings the next committee.
#[derive(Clone, Copy)]
pub struct Spec {
    pub attested: u64,
    pub finalized: u64,
    pub signature: u64,
    pub next: bool,
    pub signers: u32,
}

impl Spec {
    pub fn new(attested: u64, finalized: u64, signature: u64) -> Self {
        Spec {
            attested,
            finalized,
            signature,
            next: false,
            signers: 500,
        }
    }

    pub fn with_next(self) -> Self {
        Spec { next: true, ..self }
    }

    pub fn signers(self, signers: u32) -> Self {
        Spec { signers, ..self }
    }
}

pub struct Chain {
    /// A host of its own for the key arithmetic, so that tests can meter theirs.
    crypto: Env,
    /// The first epoch with the new fork's version and layout.
    pub fork_epoch: u64,
    genesis_validators_root: Hash,
    committees: RefCell<HashMap<u64, Rc<Members>>>,
}

impl Chain {
    pub fn new(fork_epoch: u64) -> Self {
        let crypto = super::quiet();
        crypto.cost_estimate().budget().reset_unlimited();
        Chain {
            crypto,
            fork_epoch,
            genesis_validators_root: sha(&[b"test chain"]),
            committees: RefCell::default(),
        }
    }

    pub fn config(&self, env: &Env) -> Config {
        let fork = |version: [u8; 4], [finalized_root, current_committee, next_committee, block_hash]: [u32; 4]| Fork {
            version: BytesN::from_array(env, &version),
            finalized_root,
            current_committee,
            next_committee,
            block_hash,
        };
        Config {
            chain_id: 31337,
            genesis_time: GENESIS_TIME,
            genesis_validators_root: BytesN::from_array(env, &self.genesis_validators_root),
            forks: Vec::from_array(env, [fork(OLD_VERSION, OLD), fork(NEW_VERSION, NEW)]),
            max_age: 14 * 24 * 60 * 60,
        }
    }

    pub fn time_of(slot: u64) -> u64 {
        GENESIS_TIME + slot * 12
    }

    pub fn fork_at(&self, slot: u64) -> u32 {
        (slot / SLOTS_PER_EPOCH >= self.fork_epoch) as u32
    }

    fn layout(&self, slot: u64) -> [u32; 4] {
        if self.fork_at(slot) == 0 {
            OLD
        } else {
            NEW
        }
    }

    pub fn members(&self, period: u64) -> Rc<Members> {
        if let Some(members) = self.committees.borrow().get(&period) {
            return members.clone();
        }
        let bls = self.crypto.crypto().bls12_381();
        let generator = Bls12381G1Affine::from_array(&self.crypto, &G1);
        let mut secrets = vec![];
        let mut keys = vec![];
        for member in 0..512u64 {
            // 31 bytes stay below the group order.
            let mut secret = [0; 32];
            secret[1..].copy_from_slice(
                &sha(&[b"secret", &period.to_le_bytes(), &member.to_le_bytes()])[1..],
            );
            let key = bls.g1_mul(
                &generator,
                &Bls12381Fr::from_bytes(BytesN::from_array(&self.crypto, &secret)),
            );
            secrets.push(secret);
            keys.push(key.to_array());
        }
        let mut aggregate = Bls12381G1Affine::from_array(&self.crypto, &keys[0]);
        for key in &keys[1..] {
            aggregate = bls.g1_add(&aggregate, &Bls12381G1Affine::from_array(&self.crypto, key));
        }
        let leaves: std::vec::Vec<Hash> = keys.iter().map(|key| key_root(&compress(key))).collect();
        let members = Rc::new(Members {
            secrets,
            keys,
            tree: Tree::new(&leaves, 512),
            aggregate: aggregate.to_array(),
        });
        self.committees.borrow_mut().insert(period, members.clone());
        members
    }

    /// A beacon block at `slot` whose state holds `state`, and its execution block.
    fn block(
        &self,
        env: &Env,
        slot: u64,
        state: &[(u32, Hash)],
    ) -> (BeaconHeader, ExecutionProof, Sparse) {
        let fork = self.fork_at(slot);
        let block_hash = self.layout(slot)[3];
        let execution = execution_header(slot, fork == 1);
        let body = Sparse::new(
            &[(block_hash, keccak(&execution))],
            sha(&[b"body", &slot.to_le_bytes()]),
        );
        let state = Sparse::new(state, sha(&[b"state", &slot.to_le_bytes()]));
        let header = BeaconHeader {
            slot,
            proposer_index: slot % 997,
            parent_root: BytesN::from_array(env, &sha(&[b"parent", &slot.to_le_bytes()])),
            state_root: BytesN::from_array(env, &state.root()),
            body_root: BytesN::from_array(env, &body.root()),
        };
        let proof = ExecutionProof {
            header: Bytes::from_slice(env, &execution),
            branch: Bytes::from_slice(env, &body.branch(block_hash)),
            fork,
        };
        (header, proof, state)
    }

    pub fn checkpoint(&self, env: &Env, slot: u64) -> Checkpoint {
        let current = self.layout(slot)[1];
        let members = self.members(slot / SLOTS_PER_PERIOD);
        let (header, execution, state) = self.block(env, slot, &[(current, members.root())]);
        let committee = CommitteeProof {
            committee: members.committee(env),
            branch: Bytes::from_slice(env, &state.branch(current)),
        };
        Checkpoint {
            header,
            execution,
            committee,
        }
    }

    pub fn update(&self, env: &Env, spec: Spec) -> Update {
        let (finalized, execution, _) = self.block(env, spec.finalized, &[]);
        let [finalized_root, _, next_gindex, _] = self.layout(spec.attested);
        let next = self.members(spec.attested / SLOTS_PER_PERIOD + 1);
        let mut state = vec![(finalized_root, header_root(&finalized))];
        if spec.next {
            state.push((next_gindex, next.root()));
        }
        let (attested, _, attested_state) = self.block(env, spec.attested, &state);

        let signature_fork = self.fork_at(spec.signature - 1);
        let version = if signature_fork == 0 {
            OLD_VERSION
        } else {
            NEW_VERSION
        };
        let fork_data_root = sha(&[&version, &[0; 28], &self.genesis_validators_root]);
        let domain: std::vec::Vec<u8> = [&[7, 0, 0, 0][..], &fork_data_root[..28]].concat();
        let signing_root = sha(&[&header_root(&attested), &domain]);
        let members = self.members(spec.signature / SLOTS_PER_PERIOD);
        // Spreads the absent members over the committee; 37 is prime to 512.
        let signs = |member: usize| ((member * 37) % 512) < spec.signers as usize;

        let bls = self.crypto.crypto().bls12_381();
        let mut participation = [0u8; 64];
        let mut absent = Vec::new(env);
        let mut secret: Option<Bls12381Fr> = None;
        for member in 0..512 {
            if signs(member) {
                participation[member / 8] |= 1 << (member % 8);
                let share = Bls12381Fr::from_bytes(BytesN::from_array(
                    &self.crypto,
                    &members.secrets[member],
                ));
                secret = Some(match secret {
                    Some(sum) => bls.fr_add(&sum, &share),
                    None => share,
                });
            } else {
                absent.push_back(members.absent_key(env, member));
            }
        }
        let message = bls.hash_to_g2(
            &Bytes::from_array(&self.crypto, &signing_root),
            &Bytes::from_slice(&self.crypto, DST),
        );
        let signature = bls.g2_mul(&message, &secret.unwrap());

        let mut next_committee = Vec::new(env);
        if spec.next {
            next_committee.push_back(CommitteeProof {
                committee: next.committee(env),
                branch: Bytes::from_slice(env, &attested_state.branch(next_gindex)),
            });
        }
        Update {
            attested_fork: self.fork_at(spec.attested),
            attested,
            finality_branch: Bytes::from_slice(env, &attested_state.branch(finalized_root)),
            finalized,
            execution,
            participation: BytesN::from_array(env, &participation),
            absent,
            signature: BytesN::from_array(env, &signature.to_array()),
            signature_slot: spec.signature,
            signature_fork,
            next_committee,
        }
    }
}
