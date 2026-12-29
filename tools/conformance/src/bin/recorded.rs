//! Replays recorded calls to real Ethereum contracts on the compiled Stellar contracts, compares
//! the answers with those of an Ethereum node and shows what a Stellar transaction would use.
//! Then changes random bytes of the proofs, after which there must never be a different answer.
//!
//! Usage: `recorded <directory with wasm files> <calls.json> [<damages> [<part of a name>]]`.

use conformance::recording::{Recording, Wasm, MAX_AGE};
use porthole_types::Proof;
use rayon::prelude::*;
use serde_json::Value;
use soroban_sdk::xdr::{Limits, ScVal, WriteXdr};
use soroban_sdk::{Bytes, IntoVal, Val, Vec as List};
use std::collections::BTreeMap;
use std::path::Path;
use std::process::ExitCode;

fn main() -> ExitCode {
    let mut arguments = std::env::args().skip(1);
    let directory = arguments.next().expect("a directory with wasm files");
    let file = arguments.next().expect("a file with recorded calls");
    let damages: usize = arguments
        .next()
        .map_or(0, |count| count.parse().expect("a number"));
    let filter = arguments.next().unwrap_or_default();

    let wasm = Wasm::read(Path::new(&directory));
    let text = std::fs::read_to_string(file).expect("a readable file");
    let file: Value = serde_json::from_str(&text).expect("JSON");
    let recordings: Vec<_> = Recording::all(&file)
        .filter(|recording| recording.name().contains(&filter))
        .collect();

    println!("codes in the proof         stored codes");
    println!("M instr.   MiB     bytes   M instr.   MiB     bytes         gas  call");
    let wrong = recordings
        .par_iter()
        .filter(|recording| !replay(recording, &wasm))
        .count();
    println!("{} calls, {wrong} wrong", recordings.len());

    let results: Vec<_> = (0..damages)
        .into_par_iter()
        .map(|seed| replay_damaged(&recordings[seed % recordings.len()], &wasm, seed as u64))
        .collect();
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for result in results {
        *counts.entry(result).or_default() += 1;
    }
    for (result, count) in &counts {
        println!("{count:6} damaged proofs: {result}");
    }
    if wrong != 0 || recordings.is_empty() || counts.contains_key(WRONG) {
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

/// Runs a call twice: with the codes in the proof, and with codes that were stored earlier.
fn replay(recording: &Recording, wasm: &Wasm) -> bool {
    let mut line = String::new();
    let mut is_right = true;
    let mut gas = 0;
    for are_stored in [false, true] {
        let stellar = recording.stellar(wasm);
        let env = &stellar.env;
        // Measured without limits, so that a call that is too expensive shows by how much.
        env.cost_estimate().disable_resource_limits();
        env.cost_estimate().budget().reset_unlimited();
        let mut items = recording.items();
        let mut stored_codes = List::new(env);
        if are_stored {
            for code in items.codes.drain(..) {
                stored_codes.push_back(stellar.porthole.store_code(&Bytes::from_slice(env, &code)));
            }
        }
        let call = recording.call(env);
        let proof = Proof {
            stored_codes,
            ..items.proof(env)
        };
        let result = stellar.run(&call, &proof);
        let resources = env.cost_estimate().resources();
        let arguments: List<Val> = (0u64, call, proof, MAX_AGE).into_val(env);
        let size = ScVal::from(&arguments)
            .to_xdr(Limits::none())
            .expect("XDR")
            .len();
        line += &format!(
            "{:8.1} {:5.1} {size:9}   ",
            resources.instructions as f64 / 1e6,
            resources.mem_bytes as f64 / 1048576.0,
        );
        match &result {
            Ok(answer) if recording.is_right(answer) => gas = answer.gas_used,
            _ => {
                is_right = false;
                line += &format!("WRONG {result:?} ");
            }
        }
    }
    println!("{line}{gas:9}  {}", recording.name());
    is_right
}

const WRONG: &str = "A DIFFERENT ANSWER";

fn replay_damaged(recording: &Recording, wasm: &Wasm, seed: u64) -> String {
    let mut state = seed;
    // SplitMix64.
    let mut random = |limit: usize| {
        state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = state;
        z = (z ^ z >> 30).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ z >> 27).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ z >> 31) % limit.max(1) as u64) as usize
    };
    let stellar = recording.stellar(wasm);
    let mut items = recording.items();
    items.damage(&mut random);
    let call = recording.call(&stellar.env);
    match stellar.run(&call, &items.proof(&stellar.env)) {
        Err(error) => error,
        // Some recordings contain more than the call reads.
        Ok(answer) if recording.is_right(&answer) => "the right answer without that item".into(),
        Ok(_) => WRONG.into(),
    }
}
