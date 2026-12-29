//! What updates cost in the compiled contract, `wasm/porthole_ethereum.wasm`, against Stellar's limits
//! per transaction. Run with `--nocapture` to see the table.

mod common;

use common::sim::{Chain, Spec, SLOTS_PER_PERIOD};
use common::*;
use porthole_ethereum::LightClientClient;
use porthole_types::{Checkpoint, Config, Update};
use soroban_sdk::xdr::{Limits, ScVal, WriteXdr};
use soroban_sdk::{Env, TryFromVal};

const WASM: &[u8] = include_bytes!("../../../wasm/porthole_ethereum.wasm");
const MAX_INSTRUCTIONS: u64 = 400_000_000;
const MAX_MEMORY: u64 = 40 * 1024 * 1024;
const MAX_TRANSACTION: usize = 132_096;
/// Room left in a transaction for everything but the arguments: envelope, footprint, fees and
/// signature. The footprint of an update names at most a few dozen ledger keys.
const OVERHEAD: usize = 4_096;

fn deploy_wasm<'a>(
    env: &'a Env,
    config: &Config,
    checkpoint: &Checkpoint,
) -> LightClientClient<'a> {
    let address = env.register(WASM, (config.clone(), checkpoint.clone()));
    LightClientClient::new(env, &address)
}

struct Cost {
    instructions: i64,
    memory: i64,
    arguments: usize,
}

/// Runs `list` under the network's limits and reports what it used.
fn measure(name: &str, env: &Env, client: &LightClientClient, list: &[Update]) -> Cost {
    let updates = updates(env, list);
    let arguments = ScVal::try_from_val(env, &updates.to_val())
        .unwrap()
        .to_xdr(Limits::none())
        .unwrap()
        .len();
    env.cost_estimate()
        .budget()
        .reset_limits(MAX_INSTRUCTIONS, MAX_MEMORY);
    let result = client.try_update(&updates);
    assert!(matches!(result, Ok(Ok(_))), "{name}: {result:?}");
    let resources = env.cost_estimate().resources();
    let cost = Cost {
        instructions: resources.instructions,
        memory: resources.mem_bytes,
        arguments,
    };
    println!(
        "{name:<44} {:>12} instructions {:>11} bytes of memory {:>8} bytes of arguments",
        cost.instructions, cost.memory, cost.arguments
    );
    assert!(
        (cost.instructions as u64) < MAX_INSTRUCTIONS && (cost.memory as u64) < MAX_MEMORY,
        "{name}"
    );
    assert!(cost.arguments + OVERHEAD < MAX_TRANSACTION, "{name}");
    env.cost_estimate().budget().reset_unlimited();
    cost
}

fn recorded(network: &str, measured: &str) -> Cost {
    let env = unlimited();
    let recording = Recording::load(network);
    set_time(&env, recording.recorded_at);
    let client = deploy_wasm(&env, &recording.config(&env), &recording.checkpoint(&env));
    let first = [
        recording.period_update(&env, 0),
        recording.period_update(&env, 1),
    ];
    match measured {
        "catch-up" => {
            let list = [
                first[0].clone(),
                first[1].clone(),
                recording.finality_update(&env),
                recording.period_update(&env, 2),
            ];
            measure(
                &format!("{network}: 2 periods and a committee, one call"),
                &env,
                &client,
                &list,
            )
        }
        "committee" => {
            client.update(&updates(&env, &first));
            measure(
                &format!("{network}: committee update"),
                &env,
                &client,
                &[recording.period_update(&env, 2)],
            )
        }
        _ => {
            client.update(&updates(&env, &first));
            measure(
                &format!("{network}: finality update"),
                &env,
                &client,
                &[recording.finality_update(&env)],
            )
        }
    }
}

#[test]
fn real_updates_fit_in_a_transaction() {
    for network in ["mainnet", "sepolia"] {
        for measured in ["finality", "committee", "catch-up"] {
            recorded(network, measured);
        }
    }
}

#[test]
fn the_worst_single_update_fits() {
    // Gloas indices are the deepest; 342 signers leave 170 absent keys to prove and subtract.
    let env = unlimited();
    let chain = Chain::new(0);
    let start = 100 * SLOTS_PER_PERIOD + 64;
    set_time(&env, Chain::time_of(start) + 30);
    let client = deploy_wasm(&env, &chain.config(&env), &chain.checkpoint(&env, start));
    let attested = start + 300;
    let update = chain.update(
        &env,
        Spec::new(attested, attested - 64, attested + 1)
            .with_next()
            .signers(342),
    );
    set_time(&env, Chain::time_of(attested + 1) + 6);
    measure(
        "simulated: 342 signers and a committee",
        &env,
        &client,
        &[update],
    );
}

#[test]
fn several_periods_fit_in_one_call() {
    let env = unlimited();
    let chain = Chain::new(0);
    let start = 100 * SLOTS_PER_PERIOD + 64;
    set_time(&env, Chain::time_of(start) + 30);
    let client = deploy_wasm(&env, &chain.config(&env), &chain.checkpoint(&env, start));
    let periods = 6;
    let mut list = vec![];
    for period in 100..100 + periods {
        let attested = period * SLOTS_PER_PERIOD + 300;
        list.push(
            chain.update(
                &env,
                Spec::new(attested, attested - 64, attested + 1)
                    .with_next()
                    .signers(480),
            ),
        );
    }
    let now = (100 + periods) * SLOTS_PER_PERIOD + 900;
    list.push(chain.update(&env, Spec::new(now, now - 64, now + 1).signers(480)));
    set_time(&env, Chain::time_of(now + 1) + 6);
    measure(
        &format!("simulated: {periods} periods and finality, 480 signers"),
        &env,
        &client,
        &list,
    );
}
