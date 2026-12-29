//! Recorded calls, and the compiled contracts on a local Stellar with one Ethereum block.

use crate::json::{bytes, fixed};
use porthole_types::{
    Answer, Block, Call, Config, Ethereum, EthereumError, Outcome, PortholeClient, Proof, Rules,
    Update,
};
use serde_json::Value;
use soroban_sdk::testutils::{EnvTestConfig, Ledger};
use soroban_sdk::{contract, contractimpl, Address, Bytes, BytesN, Env, Vec as List};
use std::path::Path;

/// How old the state is when the call runs, in seconds.
pub const AGE: u64 = 780;
pub const MAX_AGE: u64 = 1800;
pub const GAS: u64 = 1 << 24;

/// Stands for the light client and knows a single block, or that one and a newer one.
#[contract]
struct FixedBlock;

#[contractimpl]
impl FixedBlock {
    pub fn __constructor(env: Env, chain_id: u64, block: Block) {
        env.storage().instance().set(&0, &chain_id);
        env.storage().instance().set(&1, &block);
    }

    /// Somebody brings news: from now on, the newest block is another one.
    pub fn move_on(env: Env) {
        let block = Self::latest(env.clone());
        let newer = Block {
            number: block.number + 32,
            state_root: BytesN::from_array(&env, &[7; 32]),
            ..block.clone()
        };
        env.storage().instance().set(&1, &newer);
        env.storage().instance().set(&2, &block);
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
        let older: Option<Block> = env.storage().instance().get(&2);
        [Some(Self::latest(env)), older]
            .into_iter()
            .flatten()
            .find(|block| block.number == number)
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

pub struct Recording<'a> {
    pub file: &'a Value,
    pub call: &'a Value,
}

/// The items of a proof, before they become Stellar values.
#[derive(Clone)]
pub struct Items {
    pub nodes: Vec<Vec<u8>>,
    pub codes: Vec<Vec<u8>>,
}

pub struct Wasm {
    pub porthole: Vec<u8>,
    pub precompiles: Vec<u8>,
}

/// Stellar with the contracts on it.
pub struct Stellar<'a> {
    pub env: Env,
    pub porthole: PortholeClient<'a>,
    light_client: FixedBlockClient<'a>,
}

impl Stellar<'_> {
    /// From now on the light client knows a newer block, too.
    pub fn move_on(&self) {
        self.light_client.move_on();
    }
}

impl Wasm {
    pub fn read(directory: &Path) -> Self {
        let read = |name: &str| std::fs::read(directory.join(name)).expect("a wasm file");
        Wasm {
            porthole: read("porthole.wasm"),
            precompiles: read("porthole_precompiles.wasm"),
        }
    }
}

impl<'a> Recording<'a> {
    /// All calls of a file.
    pub fn all(file: &'a Value) -> impl Iterator<Item = Self> {
        let calls = file["calls"].as_array().expect("calls").iter();
        calls.map(move |call| Recording { file, call })
    }

    pub fn name(&self) -> &str {
        self.call["name"].as_str().expect("a name")
    }

    pub fn items(&self) -> Items {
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

    pub fn stellar(&self, wasm: &Wasm) -> Stellar<'static> {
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
        let light_client = FixedBlockClient::new(&env, &ethereum);
        let arguments: (Address, Address) = (ethereum, precompiles);
        let porthole = env.register(&wasm.porthole[..], arguments);
        let porthole = PortholeClient::new(&env, &porthole);
        Stellar {
            env,
            porthole,
            light_client,
        }
    }

    pub fn call(&self, env: &Env) -> Call {
        Call {
            from: BytesN::from_array(env, &fixed(&self.call["from"])),
            to: BytesN::from_array(env, &fixed(&self.call["to"])),
            data: Bytes::from_slice(env, &bytes(&self.call["data"])),
            gas: GAS,
        }
    }

    /// Whether this is what the Ethereum node said.
    pub fn is_right(&self, answer: &Answer) -> bool {
        if self.call["reverted"].as_bool().expect("a flag") {
            return answer.outcome != Outcome::Returned;
        }
        let data: Vec<u8> = answer.data.iter().collect();
        answer.outcome == Outcome::Returned && data == bytes(&self.call["result"])
    }
}

impl Items {
    pub fn proof(&self, env: &Env) -> Proof {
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
    pub fn damage(&mut self, random: &mut impl FnMut(usize) -> usize) {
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
    pub fn run(&self, call: &Call, proof: &Proof) -> Result<Answer, String> {
        match self.porthole.try_call(&0, call, proof, &MAX_AGE) {
            Ok(answer) => Ok(answer.expect("a readable answer")),
            Err(Ok(error)) => Err(format!("{error:?}")),
            Err(Err(error)) => Err(format!("{error:?}")),
        }
    }
}
