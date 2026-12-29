//! Asks for BlackRock's BUIDL fund, with recorded state of Ethereum.

use conformance::recording::{Recording, Wasm};
use fund_size::{FundSize, FundSizeClient};
use porthole_types::Proof;
use soroban_sdk::{Vec, U256};
use std::path::Path;

#[test]
fn the_contract_knows_the_size_of_buidl() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let text = std::fs::read_to_string(root.join("vectors/calls.json")).unwrap();
    let file = serde_json::from_str(&text).unwrap();
    let recording = Recording::all(&file)
        .find(|recording| recording.name() == "buidl_totalSupply")
        .unwrap();
    let stellar = recording.stellar(&Wasm::read(&root.join("wasm")));
    let env = &stellar.env;
    let contract = env.register(FundSize, (stellar.porthole.address.clone(),));
    let fund = FundSizeClient::new(env, &contract);
    let token = recording.call(env).to;

    let proof = recording.items().proof(env);
    // The token has 6 decimals, so these are 158 million dollars.
    let expected = U256::from_u128(env, 0x906b_1e03_84fd);
    assert_eq!(fund.size(&token, &Vec::new(env), &0, &proof), expected);

    let incomplete = Proof {
        nodes: proof.nodes.slice(1..),
        ..proof
    };
    assert!(fund
        .try_size(&token, &Vec::new(env), &0, &incomplete)
        .is_err());
}
