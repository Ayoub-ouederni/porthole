//! Real data of Ethereum mainnet (Fulu) and Sepolia (Gloas), recorded by
//! `scripts/record-beacon.ts`: accepted as it is, and refused by name once damaged.

mod common;

use common::*;
use porthole_types::{EthereumError, Update};
use soroban_sdk::testutils::Events;
use soroban_sdk::{Bytes, BytesN, Env};

const NETWORKS: [&str; 2] = ["mainnet", "sepolia"];
const SLOTS_PER_PERIOD: u64 = 8192;

/// The recording's updates: periods C - 2, C - 1 and C, then the finality update.
struct Recorded {
    period: [Update; 3],
    finality: Update,
}

fn recorded(env: &Env, recording: &Recording) -> Recorded {
    Recorded {
        period: [0, 1, 2].map(|index| recording.period_update(env, index)),
        finality: recording.finality_update(env),
    }
}

#[test]
fn the_checkpoint_is_the_first_block() {
    for network in NETWORKS {
        let env = unlimited();
        let recording = Recording::load(network);
        let client = recording.deploy(&env);
        let latest = client.latest();
        let checkpoint = recording.checkpoint(&env);
        assert_same_block(&latest, recording.block(0));
        assert_eq!(
            (latest.beacon_slot, latest.signers),
            (checkpoint.header.slot, 0)
        );
        let period = checkpoint.header.slot / SLOTS_PER_PERIOD;
        assert!(client.has_committee(&period) && !client.has_committee(&(period + 1)));
        assert_eq!(client.config(), recording.config(&env));
        assert_eq!(client.block(&latest.number), Some(latest));
    }
}

#[test]
fn two_periods_are_caught_up_in_one_call() {
    for network in NETWORKS {
        let env = unlimited();
        let recording = Recording::load(network);
        let client = recording.deploy(&env);
        let updates = recorded(&env, &recording);
        let [first, second, third] = updates.period.clone();
        let list = common::updates(&env, &[first, second, updates.finality.clone(), third]);
        let latest = client.update(&list);

        assert_same_block(&latest, recording.block(4));
        assert_eq!(latest.beacon_slot, updates.finality.finalized.slot);
        let signers: u32 = updates
            .finality
            .participation
            .to_array()
            .iter()
            .map(|byte| byte.count_ones())
            .sum();
        assert_eq!(latest.signers, signers);
        assert_eq!(client.latest(), latest);
        let now = updates.finality.signature_slot / SLOTS_PER_PERIOD;
        assert!(client.has_committee(&now) && client.has_committee(&(now + 1)));
        assert!(!client.has_committee(&(now - 1)) && !client.has_committee(&(now - 2)));
        for index in [2, 4] {
            let number = u64::from_str_radix(
                recording.block(index)["number"]
                    .as_str()
                    .unwrap()
                    .trim_start_matches("0x"),
                16,
            );
            assert_same_block(
                &client.block(&number.unwrap()).unwrap(),
                recording.block(index),
            );
        }
    }
}

#[test]
fn one_update_at_a_time() {
    for network in NETWORKS {
        let env = unlimited();
        let recording = Recording::load(network);
        let client = recording.deploy(&env);
        let updates = recorded(&env, &recording);
        let start = client.latest();
        let period = start.beacon_slot / SLOTS_PER_PERIOD;

        // The first finalizes the checkpoint itself: it only brings the next committee.
        assert_eq!(
            client.update(&common::updates(&env, &updates.period[..1])),
            start
        );
        assert!(client.has_committee(&(period + 1)));
        let second = client.update(&common::updates(&env, &updates.period[1..2]));
        assert_same_block(&second, recording.block(2));
        assert!(!client.has_committee(&period) && client.has_committee(&(period + 2)));
        let newest = client.update(&common::updates(
            &env,
            std::slice::from_ref(&updates.finality),
        ));
        assert_same_block(&newest, recording.block(4));
        // The last best update finalized an older block than the finality update: it brings
        // the committee of the next period and nothing else.
        assert_eq!(
            client.update(&common::updates(&env, &updates.period[2..])),
            newest
        );
        assert!(client.has_committee(&(period + 3)));
    }
}

#[test]
fn a_replay_is_skipped_without_error() {
    for network in NETWORKS {
        let env = unlimited();
        let recording = Recording::load(network);
        let client = recording.deploy(&env);
        let updates = recorded(&env, &recording);
        let list = common::updates(
            &env,
            &[
                updates.period[0].clone(),
                updates.period[1].clone(),
                updates.finality.clone(),
            ],
        );
        let latest = client.update(&list);
        assert!(!env.events().all().events().is_empty());
        assert_eq!(client.update(&list), latest);
        // Skipped updates publish nothing.
        assert!(env.events().all().events().is_empty());
        assert_eq!(client.update(&common::updates(&env, &[])), latest);
    }
}

#[test]
fn an_unknown_committee_is_named() {
    for network in NETWORKS {
        let env = unlimited();
        let recording = Recording::load(network);
        let client = recording.deploy(&env);
        let finality = recording.finality_update(&env);
        assert_eq!(
            refusal(client.try_update(&common::updates(&env, &[finality]))),
            EthereumError::UnknownCommittee
        );
    }
}

type Damage = fn(&Env, &mut Update);

fn flip(bytes: &Bytes, at: u32) -> Bytes {
    let mut out = bytes.clone();
    out.set(at, bytes.get(at).unwrap() ^ 1);
    out
}

fn flip_n<const N: usize>(env: &Env, bytes: &BytesN<N>, at: usize) -> BytesN<N> {
    let mut array = bytes.to_array();
    array[at] ^= 1;
    BytesN::from_array(env, &array)
}

/// `(x, p - y)`: the same `x` with the other sign, on the curve.
fn negated_y(env: &Env, point: &BytesN<96>) -> BytesN<96> {
    const P: [u8; 48] = [
        0x1a, 0x01, 0x11, 0xea, 0x39, 0x7f, 0xe6, 0x9a, 0x4b, 0x1b, 0xa7, 0xb6, 0x43, 0x4b, 0xac,
        0xd7, 0x64, 0x77, 0x4b, 0x84, 0xf3, 0x85, 0x12, 0xbf, 0x67, 0x30, 0xd2, 0xa0, 0xf6, 0xb0,
        0xf6, 0x24, 0x1e, 0xab, 0xff, 0xfe, 0xb1, 0x53, 0xff, 0xff, 0xb9, 0xfe, 0xff, 0xff, 0xff,
        0xff, 0xaa, 0xab,
    ];
    let mut array = point.to_array();
    let mut borrow = 0i16;
    for index in (0..48).rev() {
        let mut digit = P[index] as i16 - array[48 + index] as i16 - borrow;
        borrow = (digit < 0) as i16;
        if digit < 0 {
            digit += 256;
        }
        array[48 + index] = digit as u8;
    }
    BytesN::from_array(env, &array)
}

/// The finality update with one field damaged at a time, and the error each must give.
fn finality_damages(network: &str) -> std::vec::Vec<(&'static str, Damage, EthereumError)> {
    use EthereumError::*;
    let mainnet = network == "mainnet";
    vec![
        ("attested.slot", |_, u| u.attested.slot -= 1, BadSignature),
        (
            "attested.proposer_index",
            |_, u| u.attested.proposer_index ^= 1,
            BadSignature,
        ),
        (
            "attested.parent_root",
            |env, u| u.attested.parent_root = flip_n(env, &u.attested.parent_root, 0),
            BadSignature,
        ),
        (
            "attested.state_root",
            |env, u| u.attested.state_root = flip_n(env, &u.attested.state_root, 31),
            BadFinalityProof,
        ),
        (
            "attested.body_root",
            |env, u| u.attested.body_root = flip_n(env, &u.attested.body_root, 5),
            BadSignature,
        ),
        ("attested_fork", |_, u| u.attested_fork ^= 1, WrongFork),
        (
            "finalized.slot",
            |_, u| u.finalized.slot -= 1,
            BadFinalityProof,
        ),
        (
            "finalized.proposer_index",
            |_, u| u.finalized.proposer_index += 1,
            BadFinalityProof,
        ),
        (
            "finalized.parent_root",
            |env, u| u.finalized.parent_root = flip_n(env, &u.finalized.parent_root, 9),
            BadFinalityProof,
        ),
        (
            "finalized.state_root",
            |env, u| u.finalized.state_root = flip_n(env, &u.finalized.state_root, 0),
            BadFinalityProof,
        ),
        (
            "finalized.body_root",
            |env, u| u.finalized.body_root = flip_n(env, &u.finalized.body_root, 0),
            BadFinalityProof,
        ),
        (
            "finality_branch byte",
            |_, u| u.finality_branch = flip(&u.finality_branch, 40),
            BadFinalityProof,
        ),
        (
            "finality_branch shorter",
            |_, u| u.finality_branch = u.finality_branch.slice(32..),
            BadFinalityProof,
        ),
        (
            "finality_branch longer",
            |env, u| u.finality_branch.append(&Bytes::from_array(env, &[0; 32])),
            BadFinalityProof,
        ),
        (
            "execution.header byte",
            |_, u| u.execution.header = flip(&u.execution.header, 100),
            BadExecutionProof,
        ),
        (
            "execution.header shorter",
            |_, u| u.execution.header = u.execution.header.slice(..u.execution.header.len() - 1),
            BadExecutionProof,
        ),
        (
            "execution.branch byte",
            |_, u| u.execution.branch = flip(&u.execution.branch, 0),
            BadExecutionProof,
        ),
        (
            "execution.branch shorter",
            |_, u| u.execution.branch = u.execution.branch.slice(32..),
            BadExecutionProof,
        ),
        ("execution.fork", |_, u| u.execution.fork ^= 1, WrongFork),
        (
            "execution.fork unknown",
            |_, u| u.execution.fork = 7,
            WrongFork,
        ),
        (
            "participation one less",
            |env, u| {
                let mut bits = u.participation.to_array();
                let byte = bits.iter().position(|byte| *byte != 0).unwrap();
                bits[byte] &= bits[byte] - 1;
                u.participation = BytesN::from_array(env, &bits);
            },
            BadAbsentKey,
        ),
        (
            "participation one more",
            |env, u| {
                let mut bits = u.participation.to_array();
                let byte = bits.iter().position(|byte| *byte != 0xff).unwrap();
                bits[byte] |= !bits[byte] & bits[byte].wrapping_add(1);
                u.participation = BytesN::from_array(env, &bits);
            },
            BadAbsentKey,
        ),
        (
            "participation empty",
            |env, u| u.participation = BytesN::from_array(env, &[0; 64]),
            NotEnoughSigners,
        ),
        (
            "absent dropped",
            |_, u| {
                u.absent.pop_back();
            },
            BadAbsentKey,
        ),
        (
            "absent repeated",
            |_, u| {
                let last = u.absent.last().unwrap();
                u.absent.push_back(last);
            },
            BadAbsentKey,
        ),
        (
            "absent reordered",
            |_, u| {
                let (first, second) = (u.absent.get(0).unwrap(), u.absent.get(1).unwrap());
                u.absent.set(0, second);
                u.absent.set(1, first);
            },
            BadAbsentKey,
        ),
        (
            "absent key off the curve",
            |env, u| {
                let mut key = u.absent.get(0).unwrap();
                key.key = flip_n(env, &key.key, 95);
                u.absent.set(0, key);
            },
            BadAbsentKey,
        ),
        (
            "absent key with flags",
            |env, u| {
                let mut key = u.absent.get(0).unwrap();
                let mut bytes = key.key.to_array();
                bytes[0] |= 0x80;
                key.key = BytesN::from_array(env, &bytes);
                u.absent.set(0, key);
            },
            BadAbsentKey,
        ),
        (
            "absent key with the other y",
            |env, u| {
                let mut key = u.absent.get(0).unwrap();
                key.key = negated_y(env, &key.key);
                u.absent.set(0, key);
            },
            BadAbsentKey,
        ),
        (
            "absent key of another member",
            |_, u| {
                let mut key = u.absent.get(0).unwrap();
                key.key = u.absent.get(1).unwrap().key;
                u.absent.set(0, key);
            },
            BadAbsentKey,
        ),
        (
            "absent branch",
            |env, u| {
                let mut key = u.absent.get(0).unwrap();
                key.branch = flip_n(env, &key.branch, 200);
                u.absent.set(0, key);
            },
            BadAbsentKey,
        ),
        (
            "signature byte",
            |env, u| u.signature = flip_n(env, &u.signature, 191),
            BadSignature,
        ),
        (
            "signature with flags",
            |env, u| {
                let mut bytes = u.signature.to_array();
                bytes[0] |= 0x20;
                u.signature = BytesN::from_array(env, &bytes);
            },
            BadSignature,
        ),
        (
            "signature above the modulus",
            |env, u| u.signature = BytesN::from_array(env, &[0x1f; 192]),
            BadSignature,
        ),
        (
            "signature at infinity",
            |env, u| {
                let mut bytes = [0; 192];
                bytes[0] = 0x40;
                u.signature = BytesN::from_array(env, &bytes);
            },
            BadSignature,
        ),
        (
            "signature_slot at the attested slot",
            |_, u| u.signature_slot = u.attested.slot,
            SlotsOutOfOrder,
        ),
        (
            "signature_slot in the future",
            |_, u| u.signature_slot += 2 * SLOTS_PER_PERIOD,
            SlotsOutOfOrder,
        ),
        (
            "signature_fork",
            |_, u| u.signature_fork ^= 1,
            if mainnet { BadSignature } else { WrongFork },
        ),
        (
            "next_committee twice",
            |env, u| {
                let proof = porthole_types::CommitteeProof {
                    committee: porthole_types::Committee {
                        keys_root: BytesN::from_array(env, &[1; 32]),
                        aggregate: BytesN::from_array(env, &[0; 96]),
                    },
                    branch: Bytes::new(env),
                };
                u.next_committee.push_back(proof.clone());
                u.next_committee.push_back(proof);
            },
            BadCommitteeProof,
        ),
    ]
}

/// A client that knows the committee which signed the finality update.
fn ready<'a>(env: &'a Env, recording: &Recording) -> porthole_ethereum::LightClientClient<'a> {
    let client = recording.deploy(env);
    let updates = recorded(env, recording);
    client.update(&common::updates(env, &updates.period[..2]));
    client
}

#[test]
fn every_damaged_field_of_a_finality_update_is_named() {
    for network in NETWORKS {
        let env = unlimited();
        let recording = Recording::load(network);
        let finality = recording.finality_update(&env);
        // A signature under the other fork over a header of the epoch it may have been signed
        // in, now or a slot later, contradicts itself.
        let latest_signature =
            (recording.recorded_at - big(&recording.json["config"]["genesisTime"])) / 12 + 1;
        for (name, damage, mut expected) in finality_damages(network) {
            if name == "signature_fork"
                && network == "mainnet"
                && finality.attested.slot / 32 >= latest_signature / 32
            {
                expected = EthereumError::WrongFork;
            }
            let env = unlimited();
            let client = ready(&env, &recording);
            let mut update = recording.finality_update(&env);
            damage(&env, &mut update);
            let error = refusal(client.try_update(&common::updates(&env, &[update])));
            assert_eq!(error, expected, "{network}: {name}");
        }
    }
}

#[test]
fn the_unsigned_signature_slot_changes_nothing_within_its_period() {
    for network in NETWORKS {
        let env = unlimited();
        let recording = Recording::load(network);
        let client = ready(&env, &recording);
        let mut update = recording.finality_update(&env);
        // Validators do not sign it; any slot after the attested one, in the same period and not
        // in the future, names the same committee.
        update.signature_slot = update.attested.slot + 1;
        assert_same_block(
            &client.update(&common::updates(&env, &[update])),
            recording.block(4),
        );
    }
}

#[test]
fn every_damaged_field_of_a_committee_update_is_named() {
    type CommitteeDamage = (&'static str, fn(&Env, &mut porthole_types::CommitteeProof));
    let damages: [CommitteeDamage; 7] = [
        ("keys_root", |env, p| {
            p.committee.keys_root = flip_n(env, &p.committee.keys_root, 3)
        }),
        ("aggregate off the curve", |env, p| {
            p.committee.aggregate = flip_n(env, &p.committee.aggregate, 95)
        }),
        ("aggregate with flags", |env, p| {
            let mut bytes = p.committee.aggregate.to_array();
            bytes[0] |= 0x40;
            p.committee.aggregate = BytesN::from_array(env, &bytes);
        }),
        ("aggregate with the other y", |env, p| {
            p.committee.aggregate = negated_y(env, &p.committee.aggregate)
        }),
        ("branch byte", |_, p| p.branch = flip(&p.branch, 33)),
        ("branch shorter", |_, p| p.branch = p.branch.slice(32..)),
        ("branch longer", |env, p| {
            p.branch.append(&Bytes::from_array(env, &[0; 32]))
        }),
    ];
    for network in NETWORKS {
        for (name, damage) in damages {
            let env = unlimited();
            let recording = Recording::load(network);
            let client = ready(&env, &recording);
            let mut update = recording.period_update(&env, 2);
            let mut proof = update.next_committee.get(0).unwrap();
            damage(&env, &mut proof);
            update.next_committee.set(0, proof);
            let error = refusal(client.try_update(&common::updates(&env, &[update])));
            assert_eq!(
                error,
                EthereumError::BadCommitteeProof,
                "{network}: next_committee.{name}"
            );
        }
    }
}

#[test]
fn a_committee_update_without_its_committee_still_finalizes() {
    for network in NETWORKS {
        let env = unlimited();
        let recording = Recording::load(network);
        let client = ready(&env, &recording);
        let mut update = recording.period_update(&env, 2);
        update.next_committee.pop_back();
        let period = update.attested.slot / SLOTS_PER_PERIOD;
        client.update(&common::updates(&env, &[update.clone()]));
        assert_eq!(client.latest().beacon_slot, update.finalized.slot);
        assert!(!client.has_committee(&(period + 1)));
    }
}

#[test]
fn a_committee_borrowed_from_another_update_is_refused() {
    for network in NETWORKS {
        let env = unlimited();
        let recording = Recording::load(network);
        let client = ready(&env, &recording);
        let mut finality = recording.finality_update(&env);
        let other = recording.period_update(&env, 2);
        finality.next_committee = other.next_committee;
        let error = refusal(client.try_update(&common::updates(&env, &[finality])));
        assert_eq!(error, EthereumError::BadCommitteeProof, "{network}");
    }
}
