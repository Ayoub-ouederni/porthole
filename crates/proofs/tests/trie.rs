//! Compares lookups with alloy's trie, on random tries and on damaged proofs.

use alloy_primitives::{keccak256, B256, U256};
use alloy_trie::{proof::ProofRetainer, HashBuilder, Nibbles};
use porthole_proofs::rlp::{self, Item};
use porthole_proofs::trie::{get, NodeSource, TrieError, EMPTY_ROOT};
use rand::{rngs::StdRng, Rng, SeedableRng};
use std::collections::{BTreeMap, HashMap};

#[derive(Clone, Default)]
struct Nodes(HashMap<Vec<u8>, Vec<u8>>);

impl Nodes {
    fn insert(&mut self, node: &[u8]) {
        self.0.insert(keccak256(node).to_vec(), node.to_vec());
    }
}

impl NodeSource for Nodes {
    fn node(&self, hash: &[u8]) -> Option<&[u8]> {
        self.0.get(hash).map(Vec::as_slice)
    }
}

/// A trie of `size` entries and the nodes on the way to `targets`.
fn build(entries: &BTreeMap<B256, Vec<u8>>, targets: &[B256]) -> (B256, Nodes) {
    let paths = targets.iter().map(|key| Nibbles::unpack(key)).collect();
    let mut builder = HashBuilder::default().with_proof_retainer(ProofRetainer::new(paths));
    for (key, value) in entries {
        builder.add_leaf(Nibbles::unpack(key), value);
    }
    let root = builder.root();
    let mut nodes = Nodes::default();
    for (_, node) in builder.take_proof_nodes().into_inner() {
        nodes.insert(&node);
    }
    (root, nodes)
}

fn random_entries(rng: &mut StdRng, size: usize) -> BTreeMap<B256, Vec<u8>> {
    (0..size)
        .map(|_| {
            let mut key: [u8; 32] = rng.random();
            // Shared prefixes make extension nodes.
            if rng.random_bool(0.5) {
                key[..3].fill(0xab);
            }
            let value = U256::from_be_bytes(rng.random::<[u8; 32]>()) >> rng.random_range(0..255);
            (B256::from(key), alloy_rlp::encode(value))
        })
        .collect()
}

#[test]
fn finds_every_entry_and_proves_every_absence() {
    let mut rng = StdRng::seed_from_u64(1);
    for size in [1, 2, 3, 17, 200, 3_000] {
        let entries = random_entries(&mut rng, size);
        let mut keys: Vec<B256> = entries.keys().take(100).copied().collect();
        keys.extend((0..100).map(|_| B256::from(rng.random::<[u8; 32]>())));
        // Neighbours of existing keys differ only at the very end.
        keys.extend(entries.keys().take(50).map(|key| {
            let mut near = *key;
            near[31] ^= 1;
            near
        }));
        let (root, nodes) = build(&entries, &keys);
        for key in keys {
            let found = get(&nodes, &root.0, &key.0).unwrap();
            assert_eq!(found, entries.get(&key).map(Vec::as_slice));
        }
    }
}

#[test]
fn an_empty_trie_holds_nothing() {
    assert_eq!(alloy_trie::EMPTY_ROOT_HASH.0, EMPTY_ROOT);
    assert_eq!(get(&Nodes::default(), &EMPTY_ROOT, &[7; 32]), Ok(None));
}

/// Whatever node is taken away or changed, the answer is the true one or none at all.
#[test]
fn damaged_proofs_never_give_another_answer() {
    let mut rng = StdRng::seed_from_u64(2);
    let entries = random_entries(&mut rng, 500);
    let present = *entries.keys().nth(250).unwrap();
    for key in [present, B256::from(rng.random::<[u8; 32]>())] {
        let truth = entries.get(&key).map(Vec::as_slice);
        let (root, nodes) = build(&entries, &[key]);
        for (hash, node) in &nodes.0 {
            let mut without = nodes.clone();
            without.0.remove(hash);
            let missing = TrieError::Missing(hash.as_slice().try_into().unwrap());
            assert_eq!(get(&without, &root.0, &key.0), Err(missing));
            for _ in 0..200 {
                let mut changed = node.clone();
                let index = rng.random_range(0..changed.len());
                changed[index] ^= 1 << rng.random_range(0..8);
                let mut damaged = without.clone();
                damaged.insert(&changed);
                assert_eq!(get(&damaged, &root.0, &key.0), Err(missing));
            }
        }
        assert_eq!(get(&nodes, &root.0, &key.0), Ok(truth));
    }
}

/// Even a source that lies about hashes can only cause errors, never a panic.
#[test]
fn arbitrary_nodes_never_panic() {
    struct Liar(Vec<u8>);
    impl NodeSource for Liar {
        fn node(&self, _: &[u8]) -> Option<&[u8]> {
            Some(&self.0)
        }
    }
    let mut rng = StdRng::seed_from_u64(3);
    let (_, nodes) = build(
        &random_entries(&mut rng, 300),
        &[B256::ZERO, B256::repeat_byte(0xab)],
    );
    let samples: Vec<Vec<u8>> = nodes.0.into_values().collect();
    for round in 0..100_000 {
        let mut bytes = samples[round % samples.len()].clone();
        for _ in 0..rng.random_range(1..6) {
            let index = rng.random_range(0..bytes.len());
            bytes[index] = rng.random();
        }
        // A node that contains itself would never end, so give up on keys that run out.
        let _ = get(&Liar(bytes), &[1; 32], &rng.random());
    }
}

#[test]
fn rlp_must_be_canonical() {
    assert_eq!(rlp::single(&[0x05]), Ok(Item::String(&[5])));
    assert_eq!(rlp::single(&[0x81, 0x80]), Ok(Item::String(&[0x80])));
    for wrong in [
        &[][..],
        &[0x81, 0x05],       // a small byte with a prefix
        &[0xb8, 0x01, 0x80], // a short string with a long prefix
        &[0xb9, 0x00, 0x38], // a length with a leading zero
        &[0x82, 0x01],       // too short
        &[0x05, 0x05],       // something follows
    ] {
        assert!(rlp::single(wrong).is_err(), "{wrong:x?}");
    }
    assert!(Item::String(&[0, 1]).u64().is_err());
    assert_eq!(Item::String(&[1, 0]).u64(), Ok(256));
}
