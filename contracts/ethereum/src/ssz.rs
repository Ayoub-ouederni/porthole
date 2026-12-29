//! The few SSZ roots the light client needs, hashed with the host's SHA-256.
//! <https://github.com/ethereum/consensus-specs/blob/v1.7.3/ssz/simple-serialize.md#merkleization>

use porthole_types::BeaconHeader;
use soroban_sdk::{Bytes, Env};

pub type Root = [u8; 32];

const ZERO: Root = [0; 32];
/// `hash(ZERO, ZERO)`: two empty chunks.
const ZERO_PAIR: Root = [
    0xf5, 0xa5, 0xfd, 0x42, 0xd1, 0x6a, 0x20, 0x30, 0x27, 0x98, 0xef, 0x6e, 0xd3, 0x09, 0x97, 0x9b,
    0x43, 0x00, 0x3d, 0x23, 0x20, 0xd9, 0xf0, 0xe8, 0xea, 0x98, 0x31, 0xa9, 0x27, 0x59, 0xfb, 0x4b,
];
const DOMAIN_SYNC_COMMITTEE: [u8; 4] = [7, 0, 0, 0];
/// The deepest branch a `u32` generalized index allows.
const MAX_BRANCH_BYTES: usize = 31 * 32;

pub fn hash(env: &Env, left: &[u8], right: &[u8]) -> Root {
    let mut pair = [0; 64];
    pair[..32].copy_from_slice(left);
    pair[32..].copy_from_slice(right);
    env.crypto()
        .sha256(&Bytes::from_array(env, &pair))
        .to_array()
}

fn uint64(value: u64) -> Root {
    let mut chunk = ZERO;
    chunk[..8].copy_from_slice(&value.to_le_bytes());
    chunk
}

/// Number of levels between the root and a generalized index.
pub fn depth(gindex: u32) -> u32 {
    31 - gindex.leading_zeros()
}

pub fn header_root(env: &Env, header: &BeaconHeader) -> Root {
    let slot = hash(env, &uint64(header.slot), &uint64(header.proposer_index));
    let roots = hash(
        env,
        &header.parent_root.to_array(),
        &header.state_root.to_array(),
    );
    let body = hash(env, &header.body_root.to_array(), &ZERO);
    hash(
        env,
        &hash(env, &slot, &roots),
        &hash(env, &body, &ZERO_PAIR),
    )
}

/// Root of a compressed key, a `Bytes48`: two chunks, the second padded with zeros.
pub fn key_root(env: &Env, key: &[u8; 48]) -> Root {
    let mut chunks = [0; 64];
    chunks[..48].copy_from_slice(key);
    env.crypto()
        .sha256(&Bytes::from_array(env, &chunks))
        .to_array()
}

/// Root of `SyncCommittee { pubkeys, aggregate_pubkey }`.
pub fn committee_root(env: &Env, keys_root: &Root, aggregate: &[u8; 48]) -> Root {
    hash(env, keys_root, &key_root(env, aggregate))
}

/// What the sync committee signs for a header under a fork version.
pub fn signing_root(
    env: &Env,
    header_root: &Root,
    version: &[u8; 4],
    genesis_validators_root: &Root,
) -> Root {
    let mut version_chunk = ZERO;
    version_chunk[..4].copy_from_slice(version);
    let fork_data_root = hash(env, &version_chunk, genesis_validators_root);
    let mut domain = ZERO;
    domain[..4].copy_from_slice(&DOMAIN_SYNC_COMMITTEE);
    domain[4..].copy_from_slice(&fork_data_root[..28]);
    hash(env, header_root, &domain)
}

/// Follows `siblings`, deepest first, from `leaf` at `gindex` up to the root.
pub fn walk(env: &Env, leaf: Root, siblings: &[u8], gindex: u32) -> Root {
    let mut node = leaf;
    for (level, sibling) in siblings.as_chunks::<32>().0.iter().enumerate() {
        node = if (gindex >> level) & 1 == 1 {
            hash(env, sibling, &node)
        } else {
            hash(env, &node, sibling)
        };
    }
    node
}

/// Whether `branch` leads from `leaf` at `gindex` to `root`. A branch of another length than the
/// depth of `gindex` never does.
pub fn proves(env: &Env, leaf: Root, branch: &Bytes, gindex: u32, root: &Root) -> bool {
    let length = branch.len() as usize;
    if length != depth(gindex) as usize * 32 || length > MAX_BRANCH_BYTES {
        return false;
    }
    let mut buffer = [0; MAX_BRANCH_BYTES];
    let siblings = &mut buffer[..length];
    branch.copy_into_slice(siblings);
    walk(env, leaf, siblings, gindex) == *root
}
