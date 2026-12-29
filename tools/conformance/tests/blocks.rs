//! Which block a call is about, when the light client learns of a newer one in between.

use conformance::recording::{Recording, Wasm, MAX_AGE};
use porthole_types::PortholeError;
use soroban_sdk::vec;
use std::path::Path;

#[test]
fn a_proof_stays_good_when_somebody_else_updates() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let text = std::fs::read_to_string(root.join("vectors/calls.json")).unwrap();
    let file = serde_json::from_str(&text).unwrap();
    let recording = Recording::all(&file).next().unwrap();
    let stellar = recording.stellar(&Wasm::read(&root.join("wasm")));
    let call = recording.call(&stellar.env);
    let proof = recording.items().proof(&stellar.env);
    let number = stellar.porthole.latest().number;
    let updates = vec![&stellar.env];
    let ask = |block| {
        let answer = stellar
            .porthole
            .try_update_and_call(&updates, &block, &call, &proof, &MAX_AGE);
        // The other form of the question gives the same answer.
        let other = stellar.porthole.try_call(&block, &call, &proof, &MAX_AGE);
        assert_eq!(answer, other);
        answer
            .map(|answer| answer.expect("an answer").block)
            .map_err(|error| error.expect("an error with a name"))
    };

    assert_eq!(ask(0), Ok(number));
    assert_eq!(ask(number), Ok(number));

    stellar.move_on();
    assert_eq!(ask(number), Ok(number));
    assert_eq!(ask(0), Err(PortholeError::WrongStateRoot));
    assert_eq!(ask(number + 32), Err(PortholeError::WrongStateRoot));
    assert_eq!(ask(number + 1), Err(PortholeError::UnknownBlock));
}
