//! Replays recorded calls to real Ethereum contracts on the compiled Stellar contracts, compares
//! the answers with those of an Ethereum node and shows what a Stellar transaction would use.
//! Then changes random bytes of the proofs, after which there must never be a different answer.
//!
//! Usage: `recorded <directory with wasm files> <calls.json> [<damages> [<part of a name>]]`.

use conformance::json::{bytes, fixed};
use porthole_types::{
    Answer, Block, Call, Config, Ethereum, EthereumError, Outcome, PortholeClient, Proof, Rules,
    Update,
};
use rayon::prelude::*;
use serde_json::Value;
use soroban_sdk::testutils::{EnvTestConfig, Ledger};
use soroban_sdk::xdr::{Limits, ScVal, WriteXdr};
use soroban_sdk::{contract, contractimpl, Address, Bytes, BytesN, Env, IntoVal, Val, Vec as List};
use std::collections::BTreeMap;
use std::path::Path;
use std::process::ExitCode;

/// How old the state is when the call runs, in seconds.
const AGE: u64 = 780;
const MAX_AGE: u64 = 1800;
const GAS: u64 = 1 << 24;

/// Stands for the light client and knows a single block.
#[contract]
struct FixedBlock;

#[contractimpl]
impl FixedBlock {
    pub fn __constructor(env: Env, chain_id: u64, block: Block) {
        env.storage().instance().set(&0, &chain_id);
        env.storage().instance().set(&1, &block);
    }
}

#[contractimpl]
impl Ethereum for FixedBlock {
    fn update(env: Env, _updates: List<Update>) -> Result<Block, EthereumError> {
        Ok(Self::latest(env))
    }

    fn latest(env: Env) -> Block {
        env.storage().instance().get(&1).unwrap()
    }

    fn block(env: Env, number: u64) -> Option<Block> {
        Some(Self::latest(env)).filter(|block| block.number == number)
    }

    fn has_committee(_env: Env, _period: u64) -> bool {
        false
    }

    fn config(env: Env) -> Config {
        Config {
            chain_id: env.storage().instance().get(&0).unwrap(),
            genesis_time: 0,
            genesis_validators_root: BytesN::from_array(&env, &[0; 32]),
            forks: List::new(&env),
            max_age: 0,
        }
    }
}

struct Recording<'a> {
    file: &'a Value,
    call: &'a Value,
}

/// The items of a proof, before they become Stellar values.
#[derive(Clone)]
struct Items {
    nodes: Vec<Vec<u8>>,
    codes: Vec<Vec<u8>>,
}

struct Wasm {
    porthole: Vec<u8>,
    precompiles: Vec<u8>,
}

/// Stellar with the contracts on it.
struct Stellar<'a> {
    env: Env,
    porthole: PortholeClient<'a>,
}

impl Recording<'_> {
    fn name(&self) -> &str {
        self.call["name"].as_str().expect("a name")
    }

    fn items(&self) -> Items {
        let pick = |kind: &str| {
            let positions = self.call[kind].as_array().expect("positions").iter();
            positions
                .map(|position| bytes(&self.file[kind][position.as_u64().unwrap() as usize]))
                .collect()
        };
        Items {
            nodes: pick("nodes"),
            codes: pick("codes"),
        }
    }

    fn block(&self) -> &Value {
        &self.file["blocks"][self.call["block"].as_u64().unwrap() as usize]
    }

    fn stellar(&self, wasm: &Wasm) -> Stellar<'static> {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        let block = self.block();
        let number = |field: &str| block[field].as_u64().expect("a number");
        env.ledger().set_timestamp(number("timestamp") + AGE);
        let ethereum = env.register(
            FixedBlock,
            (
                number("chain_id"),
                Block {
                    number: number("number"),
                    hash: BytesN::from_array(&env, &fixed(&block["hash"])),
                    state_root: BytesN::from_array(&env, &fixed(&block["state_root"])),
                    timestamp: number("timestamp"),
                    fee_recipient: BytesN::from_array(&env, &fixed(&block["fee_recipient"])),
                    gas_limit: number("gas_limit"),
                    base_fee: number("base_fee") as u128,
                    prev_randao: BytesN::from_array(&env, &fixed(&block["prev_randao"])),
                    rules: match block["rules"].as_str() {
                        Some("Amsterdam") => Rules::Amsterdam,
                        _ => Rules::Osaka,
                    },
                    slot_number: number("slot_number"),
                    beacon_slot: 0,
                    signers: 512,
                },
            ),
        );
        let precompiles = env.register(&wasm.precompiles[..], ());
        let arguments: (Address, Address) = (ethereum, precompiles);
        let porthole = env.register(&wasm.porthole[..], arguments);
        let porthole = PortholeClient::new(&env, &porthole);
        Stellar { env, porthole }
    }

    fn call(&self, env: &Env) -> Call {
        Call {
            from: BytesN::from_array(env, &fixed(&self.call["from"])),
            to: BytesN::from_array(env, &fixed(&self.call["to"])),
            data: Bytes::from_slice(env, &bytes(&self.call["data"])),
            gas: GAS,
        }
    }

    /// Whether this is what the Ethereum node said.
    fn is_right(&self, answer: &Answer) -> bool {
        if self.call["reverted"].as_bool().expect("a flag") {
            return answer.outcome != Outcome::Returned;
        }
        let data: Vec<u8> = answer.data.iter().collect();
        answer.outcome == Outcome::Returned && data == bytes(&self.call["result"])
    }
}

impl Items {
    fn proof(&self, env: &Env) -> Proof {
        let list = |items: &[Vec<u8>]| {
            let items = items.iter().map(|item| Bytes::from_slice(env, item));
            List::from_iter(env, items)
        };
        Proof {
            nodes: list(&self.nodes),
            codes: list(&self.codes),
            stored_codes: List::new(env),
        }
    }

    /// Changes one item somehow.
    fn damage(&mut self, random: &mut impl FnMut(usize) -> usize) {
        let kind = if self.codes.is_empty() || random(4) != 0 {
            &mut self.nodes
        } else {
            &mut self.codes
        };
        let position = random(kind.len());
        let item = &mut kind[position];
        match random(6) {
            0 => {
                kind.remove(position);
            }
            1 => item.truncate(random(item.len())),
            2 => item.push(random(256) as u8),
            _ => {
                let byte = random(item.len());
                item[byte] ^= 1 << random(8);
            }
        }
    }
}

impl Stellar<'_> {
    fn run(&self, call: &Call, proof: &Proof) -> Result<Answer, String> {
        match self.porthole.try_call(&0, call, proof, &MAX_AGE) {
            Ok(answer) => Ok(answer.expect("a readable answer")),
            Err(Ok(error)) => Err(format!("{error:?}")),
            Err(Err(error)) => Err(format!("{error:?}")),
        }
    }
}

fn main() -> ExitCode {
    let mut arguments = std::env::args().skip(1);
    let directory = arguments.next().expect("a directory with wasm files");
    let file = arguments.next().expect("a file with recorded calls");
    let damages: usize = arguments
        .next()
        .map_or(0, |count| count.parse().expect("a number"));
    let filter = arguments.next().unwrap_or_default();

    let read = |name: &str| std::fs::read(Path::new(&directory).join(name)).expect("a wasm file");
    let wasm = Wasm {
        porthole: read("porthole.wasm"),
        precompiles: read("porthole_precompiles.wasm"),
    };
    let text = std::fs::read_to_string(file).expect("a readable file");
    let file: Value = serde_json::from_str(&text).expect("JSON");
    let recordings: Vec<_> = file["calls"]
        .as_array()
        .expect("calls")
        .iter()
        .map(|call| Recording { file: &file, call })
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
