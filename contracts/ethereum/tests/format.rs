//! `vectors/format.json`: a sample of every type of `crates/types` with the Soroban value the
//! Rust SDK makes of it. This test checks the file byte for byte; `packages/kit/test/format.test.ts`
//! checks that the TypeScript kit makes and reads the same bytes.
//!
//! After a deliberate change of format: `PORTHOLE_WRITE_VECTORS=1 cargo test -p porthole-ethereum --test format`.

mod common;

use base64::Engine as _;
use porthole_types::{
    AbsentKey, Answer, BeaconHeader, Block, Call, Checkpoint, Committee, CommitteeProof, Config,
    EthereumError, ExecutionProof, Fork, Missing, Outcome, PortholeError, Proof, Rules, Update,
};
use serde_json::{json, Value};
use soroban_sdk::xdr::{ContractEventBody, Limits, ScVal, WriteXdr};
use soroban_sdk::{
    contract, contractimpl, testutils::Events, Bytes, BytesN, Env, IntoVal, TryFromVal, Val, Vec,
};

#[contract]
struct Publisher;

#[contractimpl]
impl Publisher {}

fn hex<const N: usize>(bytes: &BytesN<N>) -> Value {
    json!(format!("0x{}", hex::encode(bytes.to_array())))
}

fn hex_bytes(bytes: &Bytes) -> Value {
    json!(format!(
        "0x{}",
        hex::encode(bytes.iter().collect::<std::vec::Vec<u8>>())
    ))
}

fn base64(value: &ScVal) -> Value {
    json!(base64::engine::general_purpose::STANDARD.encode(value.to_xdr(Limits::none()).unwrap()))
}

fn scval<T: IntoVal<Env, Val>>(env: &Env, value: T) -> ScVal {
    ScVal::try_from_val(env, &value.into_val(env)).unwrap()
}

/// Distinct bytes for each field, so that a field read in the wrong place shows.
fn filled<const N: usize>(env: &Env, seed: u8) -> BytesN<N> {
    BytesN::from_array(
        env,
        &core::array::from_fn(|index| seed.wrapping_add((index as u8).wrapping_mul(7))),
    )
}

fn fork_json(fork: &Fork) -> Value {
    json!({
        "version": hex(&fork.version),
        "finalizedRoot": fork.finalized_root,
        "currentCommittee": fork.current_committee,
        "nextCommittee": fork.next_committee,
        "blockHash": fork.block_hash,
    })
}

fn header_json(header: &BeaconHeader) -> Value {
    json!({
        "slot": header.slot.to_string(),
        "proposerIndex": header.proposer_index.to_string(),
        "parentRoot": hex(&header.parent_root),
        "stateRoot": hex(&header.state_root),
        "bodyRoot": hex(&header.body_root),
    })
}

fn execution_json(proof: &ExecutionProof) -> Value {
    json!({ "header": hex_bytes(&proof.header), "branch": hex_bytes(&proof.branch), "fork": proof.fork })
}

fn committee_proof_json(proof: &CommitteeProof) -> Value {
    json!({
        "committee": { "keysRoot": hex(&proof.committee.keys_root), "aggregate": hex(&proof.committee.aggregate) },
        "branch": hex_bytes(&proof.branch),
    })
}

fn update_json(update: &Update) -> Value {
    let absent: std::vec::Vec<Value> = update
        .absent
        .iter()
        .map(|key| json!({ "key": hex(&key.key), "branch": hex(&key.branch) }))
        .collect();
    json!({
        "attested": header_json(&update.attested),
        "attestedFork": update.attested_fork,
        "finalized": header_json(&update.finalized),
        "finalityBranch": hex_bytes(&update.finality_branch),
        "execution": execution_json(&update.execution),
        "participation": hex(&update.participation),
        "absent": absent,
        "signature": hex(&update.signature),
        "signatureSlot": update.signature_slot.to_string(),
        "signatureFork": update.signature_fork,
        "nextCommittee": update.next_committee.first().map(|proof| committee_proof_json(&proof)).unwrap_or(Value::Null),
    })
}

fn block_json(block: &Block) -> Value {
    json!({
        "number": block.number.to_string(),
        "hash": hex(&block.hash),
        "stateRoot": hex(&block.state_root),
        "timestamp": block.timestamp.to_string(),
        "feeRecipient": hex(&block.fee_recipient),
        "gasLimit": block.gas_limit.to_string(),
        "baseFee": block.base_fee.to_string(),
        "prevRandao": hex(&block.prev_randao),
        "rules": format!("{:?}", block.rules),
        "slotNumber": block.slot_number.to_string(),
        "beaconSlot": block.beacon_slot.to_string(),
        "signers": block.signers,
    })
}

fn entries(env: &Env) -> std::vec::Vec<Value> {
    let entry = |kind: &str, name: &str, value: Value, scval: ScVal| json!({ "type": kind, "name": name, "value": value, "xdr": base64(&scval) });
    let mut out = vec![];

    let fork = Fork {
        version: filled(env, 6),
        finalized_root: 169,
        current_committee: 86,
        next_committee: 87,
        block_hash: 812,
    };
    out.push(entry(
        "Fork",
        "fork",
        fork_json(&fork),
        scval(env, fork.clone()),
    ));
    let gloas = Fork {
        version: filled(env, 7),
        finalized_root: 735,
        current_committee: 2945,
        next_committee: 2946,
        block_hash: 2856,
    };
    let config = Config {
        chain_id: 11155111,
        genesis_time: 1655733600,
        genesis_validators_root: filled(env, 1),
        forks: Vec::from_array(env, [fork, gloas]),
        max_age: 1_209_600,
    };
    let config_json = json!({
        "chainId": config.chain_id.to_string(),
        "genesisTime": config.genesis_time.to_string(),
        "genesisValidatorsRoot": hex(&config.genesis_validators_root),
        "forks": config.forks.iter().map(|fork| fork_json(&fork)).collect::<std::vec::Vec<_>>(),
        "maxAge": config.max_age.to_string(),
    });
    out.push(entry("Config", "config", config_json, scval(env, config)));

    let header = BeaconHeader {
        slot: 11_899_264,
        proposer_index: u64::MAX,
        parent_root: filled(env, 2),
        state_root: filled(env, 3),
        body_root: filled(env, 4),
    };
    out.push(entry(
        "BeaconHeader",
        "beacon header",
        header_json(&header),
        scval(env, header.clone()),
    ));
    let execution = ExecutionProof {
        header: Bytes::from_slice(env, &[0xf9, 0x02, 0x10, 0xa0, 1, 2, 3]),
        branch: Bytes::from_array(env, &filled::<64>(env, 9).to_array()),
        fork: 1,
    };
    out.push(entry(
        "ExecutionProof",
        "execution proof",
        execution_json(&execution),
        scval(env, execution.clone()),
    ));
    let committee = Committee {
        keys_root: filled(env, 10),
        aggregate: filled(env, 11),
    };
    let committee_json =
        json!({ "keysRoot": hex(&committee.keys_root), "aggregate": hex(&committee.aggregate) });
    out.push(entry(
        "Committee",
        "committee",
        committee_json,
        scval(env, committee.clone()),
    ));
    let committee_proof = CommitteeProof {
        committee,
        branch: Bytes::from_array(env, &filled::<32>(env, 12).to_array()),
    };
    out.push(entry(
        "CommitteeProof",
        "committee proof",
        committee_proof_json(&committee_proof),
        scval(env, committee_proof.clone()),
    ));
    let absent = AbsentKey {
        key: filled(env, 13),
        branch: filled(env, 14),
    };
    let absent_json = json!({ "key": hex(&absent.key), "branch": hex(&absent.branch) });
    out.push(entry(
        "AbsentKey",
        "absent key",
        absent_json,
        scval(env, absent.clone()),
    ));
    let checkpoint = Checkpoint {
        header: header.clone(),
        execution: execution.clone(),
        committee: committee_proof.clone(),
    };
    let checkpoint_json = json!({
        "header": header_json(&header),
        "execution": execution_json(&execution),
        "committee": committee_proof_json(&committee_proof),
    });
    out.push(entry(
        "Checkpoint",
        "checkpoint",
        checkpoint_json,
        scval(env, checkpoint),
    ));

    let mut update = Update {
        attested: header.clone(),
        attested_fork: 1,
        finalized: BeaconHeader {
            slot: 11_899_200,
            ..header.clone()
        },
        finality_branch: Bytes::from_array(env, &filled::<96>(env, 15).to_array()),
        execution,
        participation: filled(env, 16),
        absent: Vec::from_array(
            env,
            [
                absent.clone(),
                AbsentKey {
                    key: filled(env, 17),
                    ..absent
                },
            ],
        ),
        signature: filled(env, 18),
        signature_slot: 11_899_265,
        signature_fork: 1,
        next_committee: Vec::from_array(env, [committee_proof]),
    };
    out.push(entry(
        "Update",
        "update with the next committee",
        update_json(&update),
        scval(env, update.clone()),
    ));
    update.next_committee = Vec::new(env);
    update.absent = Vec::new(env);
    out.push(entry(
        "Update",
        "update without committee or absent keys",
        update_json(&update),
        scval(env, update),
    ));

    for rules in [Rules::Osaka, Rules::Amsterdam] {
        out.push(entry(
            "Rules",
            &format!("{rules:?}"),
            json!(format!("{rules:?}")),
            scval(env, rules),
        ));
    }
    let block = Block {
        number: 12_434_766,
        hash: filled(env, 19),
        state_root: filled(env, 20),
        timestamp: 1_798_524_575,
        fee_recipient: filled(env, 21),
        gas_limit: 60_000_000,
        base_fee: u128::MAX - 5,
        prev_randao: filled(env, 22),
        rules: Rules::Amsterdam,
        slot_number: 11_899_167,
        beacon_slot: 11_899_200,
        signers: 478,
    };
    out.push(entry(
        "Block",
        "block",
        block_json(&block),
        scval(env, block),
    ));

    let call = Call {
        from: filled(env, 23),
        to: filled(env, 24),
        data: Bytes::from_slice(env, &[0x70, 0xa0, 0x82, 0x31]),
        gas: 30_000_000,
    };
    let call_json = json!({ "from": hex(&call.from), "to": hex(&call.to), "data": hex_bytes(&call.data), "gas": call.gas.to_string() });
    out.push(entry("Call", "call", call_json, scval(env, call)));
    let proof = Proof {
        nodes: Vec::from_array(
            env,
            [Bytes::from_slice(env, &[0xf8, 0x51]), Bytes::new(env)],
        ),
        codes: Vec::from_array(env, [Bytes::from_slice(env, &[0x60, 0x80, 0x60, 0x40])]),
        stored_codes: Vec::from_array(env, [filled(env, 25)]),
    };
    let proof_json = json!({
        "nodes": proof.nodes.iter().map(|node| hex_bytes(&node)).collect::<std::vec::Vec<_>>(),
        "codes": proof.codes.iter().map(|code| hex_bytes(&code)).collect::<std::vec::Vec<_>>(),
        "storedCodes": proof.stored_codes.iter().map(|hash| hex(&hash)).collect::<std::vec::Vec<_>>(),
    });
    out.push(entry("Proof", "proof", proof_json, scval(env, proof)));
    for outcome in [Outcome::Returned, Outcome::Reverted, Outcome::Halted] {
        out.push(entry(
            "Outcome",
            &format!("{outcome:?}"),
            json!(format!("{outcome:?}")),
            scval(env, outcome),
        ));
    }
    let answer = Answer {
        outcome: Outcome::Reverted,
        data: Bytes::from_slice(env, &[8, 0xc3, 0x79, 0xa0]),
        block: 24_000_000,
        timestamp: 1_798_524_575,
        gas_used: 21_000,
    };
    let answer_json = json!({
        "outcome": "Reverted",
        "data": hex_bytes(&answer.data),
        "block": answer.block.to_string(),
        "timestamp": answer.timestamp.to_string(),
        "gasUsed": answer.gas_used.to_string(),
    });
    out.push(entry("Answer", "answer", answer_json, scval(env, answer)));

    for error in [
        EthereumError::InvalidConfig,
        EthereumError::BadSignature,
        EthereumError::UnknownRules,
    ] {
        out.push(entry(
            "EthereumError",
            &format!("{error:?}"),
            json!(format!("{error:?}")),
            scval(env, error),
        ));
    }
    for error in [
        PortholeError::UnknownBlock,
        PortholeError::CodeNotProven,
        PortholeError::TooMuchMemory,
    ] {
        out.push(entry(
            "PortholeError",
            &format!("{error:?}"),
            json!(format!("{error:?}")),
            scval(env, error),
        ));
    }

    let publisher = env.register(Publisher, ());
    for slot in [Some(filled::<32>(env, 26)), None] {
        let missing = Missing {
            account: filled(env, 27),
            slot: slot.clone(),
            hash: filled(env, 28),
        };
        env.as_contract(&publisher, || missing.publish(env));
        let events = env.events().all();
        let ContractEventBody::V0(body) = &events.events().last().unwrap().body;
        let value = json!({
            "account": hex(&missing.account),
            "slot": slot.as_ref().map(hex).unwrap_or(Value::Null),
            "hash": hex(&missing.hash),
        });
        let name = if slot.is_some() {
            "missing slot"
        } else {
            "missing account"
        };
        out.push(json!({
            "type": "Missing",
            "name": name,
            "value": value,
            "topics": body.topics.iter().map(base64).collect::<std::vec::Vec<_>>(),
            "xdr": base64(&body.data),
        }));
    }
    out
}

#[test]
fn the_vectors_are_what_the_sdk_makes() {
    let env = common::quiet();
    let made = json!({ "entries": entries(&env) });
    let path = format!("{}/../../vectors/format.json", env!("CARGO_MANIFEST_DIR"));
    if std::env::var_os("PORTHOLE_WRITE_VECTORS").is_some() {
        let text = serde_json::to_string_pretty(&made).unwrap() + "\n";
        std::fs::write(&path, text).unwrap();
    }
    let recorded = std::fs::read_to_string(&path)
        .expect("vectors/format.json: write it with PORTHOLE_WRITE_VECTORS=1");
    assert!(
        serde_json::from_str::<Value>(&recorded).unwrap() == made,
        "vectors/format.json differs from what the SDK makes now"
    );
}
