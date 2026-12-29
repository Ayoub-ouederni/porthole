//! What the tests share: the recordings of `vectors/beacon/`, read into the contract's types,
//! and a client deployed at a chosen time.
#![allow(dead_code)]

pub mod sim;

use porthole_ethereum::{LightClient, LightClientClient};
use porthole_types::{
    AbsentKey, BeaconHeader, Block, Checkpoint, Committee, CommitteeProof, Config, EthereumError,
    ExecutionProof, Fork, Rules, Update,
};
use serde_json::Value;
use soroban_sdk::testutils::Ledger;
use soroban_sdk::{Bytes, BytesN, Env, Vec};

pub fn hex_bytes(value: &Value) -> std::vec::Vec<u8> {
    let text = value.as_str().expect("a hex string");
    hex::decode(text.strip_prefix("0x").expect("0x")).expect("hex")
}

pub fn bytes(env: &Env, value: &Value) -> Bytes {
    Bytes::from_slice(env, &hex_bytes(value))
}

pub fn fixed<const N: usize>(env: &Env, value: &Value) -> BytesN<N> {
    BytesN::from_array(env, &hex_bytes(value).try_into().expect("length"))
}

pub fn big(value: &Value) -> u64 {
    value
        .as_str()
        .expect("a decimal string")
        .parse()
        .expect("u64")
}

pub fn small(value: &Value) -> u32 {
    value.as_u64().expect("a number") as u32
}

pub fn config(env: &Env, value: &Value) -> Config {
    let mut forks = Vec::new(env);
    for fork in value["forks"].as_array().unwrap() {
        forks.push_back(Fork {
            version: fixed(env, &fork["version"]),
            finalized_root: small(&fork["finalizedRoot"]),
            current_committee: small(&fork["currentCommittee"]),
            next_committee: small(&fork["nextCommittee"]),
            block_hash: small(&fork["blockHash"]),
        });
    }
    Config {
        chain_id: big(&value["chainId"]),
        genesis_time: big(&value["genesisTime"]),
        genesis_validators_root: fixed(env, &value["genesisValidatorsRoot"]),
        forks,
        max_age: big(&value["maxAge"]),
    }
}

pub fn header(env: &Env, value: &Value) -> BeaconHeader {
    BeaconHeader {
        slot: big(&value["slot"]),
        proposer_index: big(&value["proposerIndex"]),
        parent_root: fixed(env, &value["parentRoot"]),
        state_root: fixed(env, &value["stateRoot"]),
        body_root: fixed(env, &value["bodyRoot"]),
    }
}

fn execution(env: &Env, value: &Value) -> ExecutionProof {
    ExecutionProof {
        header: bytes(env, &value["header"]),
        branch: bytes(env, &value["branch"]),
        fork: small(&value["fork"]),
    }
}

fn committee_proof(env: &Env, value: &Value) -> CommitteeProof {
    CommitteeProof {
        committee: Committee {
            keys_root: fixed(env, &value["committee"]["keysRoot"]),
            aggregate: fixed(env, &value["committee"]["aggregate"]),
        },
        branch: bytes(env, &value["branch"]),
    }
}

pub fn checkpoint(env: &Env, value: &Value) -> Checkpoint {
    Checkpoint {
        header: header(env, &value["header"]),
        execution: execution(env, &value["execution"]),
        committee: committee_proof(env, &value["committee"]),
    }
}

pub fn update(env: &Env, value: &Value) -> Update {
    let mut absent = Vec::new(env);
    for key in value["absent"].as_array().unwrap() {
        absent.push_back(AbsentKey {
            key: fixed(env, &key["key"]),
            branch: fixed(env, &key["branch"]),
        });
    }
    let mut next_committee = Vec::new(env);
    if !value["nextCommittee"].is_null() {
        next_committee.push_back(committee_proof(env, &value["nextCommittee"]));
    }
    Update {
        attested: header(env, &value["attested"]),
        attested_fork: small(&value["attestedFork"]),
        finalized: header(env, &value["finalized"]),
        finality_branch: bytes(env, &value["finalityBranch"]),
        execution: execution(env, &value["execution"]),
        participation: fixed(env, &value["participation"]),
        absent,
        signature: fixed(env, &value["signature"]),
        signature_slot: big(&value["signatureSlot"]),
        signature_fork: small(&value["signatureFork"]),
        next_committee,
    }
}

/// A recording of `vectors/beacon/`.
pub struct Recording {
    pub json: Value,
    pub recorded_at: u64,
}

impl Recording {
    pub fn load(network: &str) -> Self {
        let path = format!(
            "{}/../../vectors/beacon/{network}.json",
            env!("CARGO_MANIFEST_DIR")
        );
        let json: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let recorded_at = big(&json["recordedAt"]);
        Recording { json, recorded_at }
    }

    pub fn config(&self, env: &Env) -> Config {
        config(env, &self.json["config"])
    }

    pub fn checkpoint(&self, env: &Env) -> Checkpoint {
        checkpoint(env, &self.json["checkpoint"])
    }

    /// The best updates of periods C - 2, C - 1 and C, each with the next committee.
    pub fn period_update(&self, env: &Env, index: usize) -> Update {
        update(env, &self.json["periodUpdates"][index])
    }

    pub fn finality_update(&self, env: &Env) -> Update {
        update(env, &self.json["finalityUpdate"])
    }

    /// The execution blocks as a public node returned them: the checkpoint's, those of the
    /// period updates, then that of the finality update.
    pub fn block(&self, index: usize) -> &Value {
        &self.json["blocks"][index]
    }

    /// A client from the checkpoint, at the time of the recording.
    pub fn deploy<'a>(&self, env: &'a Env) -> LightClientClient<'a> {
        set_time(env, self.recorded_at);
        deploy(env, &self.config(env), &self.checkpoint(env))
    }
}

pub fn set_time(env: &Env, timestamp: u64) {
    env.ledger().set_timestamp(timestamp);
}

/// An environment that writes no test snapshot to disk.
pub fn quiet() -> Env {
    Env::new_with_config(soroban_sdk::testutils::EnvTestConfig {
        capture_snapshot_at_drop: false,
    })
}

/// An environment whose budget does not limit native tests; `tests/budget.rs` measures.
pub fn unlimited() -> Env {
    let env = quiet();
    env.cost_estimate().budget().reset_unlimited();
    env
}

pub fn deploy<'a>(env: &'a Env, config: &Config, checkpoint: &Checkpoint) -> LightClientClient<'a> {
    let address = env.register(LightClient, (config.clone(), checkpoint.clone()));
    LightClientClient::new(env, &address)
}

/// The periods whose committees `client` knows.
pub fn committees(client: &LightClientClient) -> std::vec::Vec<u64> {
    client.committees().iter().collect()
}

pub fn updates(env: &Env, list: &[Update]) -> Vec<Update> {
    Vec::from_slice(env, list)
}

/// The error of a call that must fail with a contract error.
pub fn refusal(
    result: Result<
        Result<Block, soroban_sdk::ConversionError>,
        Result<EthereumError, soroban_sdk::InvokeError>,
    >,
) -> EthereumError {
    match result {
        Err(Ok(error)) => error,
        Err(Err(error)) => panic!("the contract trapped instead of refusing: {error:?}"),
        Ok(block) => panic!("accepted: {block:?}"),
    }
}

/// Checks every field of `block` against the header a public node returned.
pub fn assert_same_block(block: &Block, rpc: &Value) {
    let quantity = |key: &str| {
        u64::from_str_radix(rpc[key].as_str().unwrap().trim_start_matches("0x"), 16).unwrap()
    };
    assert_eq!(block.number, quantity("number"));
    assert_eq!(block.hash.to_array().to_vec(), hex_bytes(&rpc["hash"]));
    assert_eq!(
        block.state_root.to_array().to_vec(),
        hex_bytes(&rpc["stateRoot"])
    );
    assert_eq!(block.timestamp, quantity("timestamp"));
    assert_eq!(
        block.fee_recipient.to_array().to_vec(),
        hex_bytes(&rpc["miner"])
    );
    assert_eq!(block.gas_limit, quantity("gasLimit"));
    assert_eq!(block.base_fee, quantity("baseFeePerGas") as u128);
    assert_eq!(
        block.prev_randao.to_array().to_vec(),
        hex_bytes(&rpc["mixHash"])
    );
    if rpc["slotNumber"].is_null() {
        assert_eq!(block.rules, Rules::Osaka);
        assert_eq!(block.slot_number, 0);
    } else {
        assert_eq!(block.rules, Rules::Amsterdam);
        assert_eq!(block.slot_number, quantity("slotNumber"));
    }
}
