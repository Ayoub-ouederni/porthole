//! Runs random programs on `porthole-evm` and on revm, the interpreter many Ethereum nodes use,
//! and compares outcome, returned data and gas.
//!
//! Usage: `random <seconds> [<first seed>]`.

use conformance::host::{FullAccount, MapHost, World};
use porthole_evm::{Address, Environment, Evm, Message, Outcome, Rules, U256};
use rayon::prelude::*;
use revm::context::result::ExecutionResult;
use revm::context::{Context, TxEnv};
use revm::context_interface::block::BlobExcessGasAndPrice;
use revm::database::{CacheDB, EmptyDB};
use revm::primitives::hardfork::SpecId;
use revm::primitives::{TxKind, B256};
use revm::state::{AccountInfo, Bytecode};
use revm::{ExecuteEvm, MainBuilder, MainContext};
use std::collections::BTreeMap;
use std::process::ExitCode;
use std::rc::Rc;
use std::time::{Duration, Instant};

const SENDER: Address = [0xee; 20];
const CONTRACTS: u8 = 4;
const BATCH: u64 = 2000;

fn main() -> ExitCode {
    let mut arguments = std::env::args().skip(1);
    let mut number = |default: u64| {
        let argument = arguments.next();
        argument.map_or(default, |text| text.parse().expect("a number"))
    };
    let duration = Duration::from_secs(number(60));
    let first_seed = number(0);
    std::panic::set_hook(Box::new(|_| ()));

    let start = Instant::now();
    let mut seed = first_seed;
    let mut outcomes: BTreeMap<String, usize> = BTreeMap::new();
    while start.elapsed() < duration {
        let results: Vec<_> = (seed..seed + BATCH)
            .into_par_iter()
            .map(|seed| (seed, std::panic::catch_unwind(|| compare(seed))))
            .collect();
        for (seed, result) in results {
            match result {
                Ok(Ok(outcome)) => *outcomes.entry(outcome).or_default() += 1,
                Ok(Err(difference)) => {
                    println!("seed {seed}: {difference}");
                    return ExitCode::FAILURE;
                }
                Err(panic) => {
                    println!("seed {seed}: panic {:?}", panic.downcast_ref::<String>());
                    return ExitCode::FAILURE;
                }
            }
        }
        seed += BATCH;
    }
    for (outcome, count) in &outcomes {
        println!("{count:8} {outcome}");
    }
    println!("{} random programs, no difference", seed - first_seed);
    ExitCode::SUCCESS
}

/// SplitMix64.
struct Random(u64);

impl Random {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ z >> 30).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ z >> 27).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ z >> 31
    }

    fn below(&mut self, limit: u64) -> u64 {
        self.next() % limit
    }

    fn one_in(&mut self, count: u64) -> bool {
        self.below(count) == 0
    }

    fn pick<T: Copy>(&mut self, items: &[T]) -> T {
        items[self.below(items.len() as u64) as usize]
    }

    /// Numbers near the edges find more mistakes than uniform ones.
    fn word(&mut self) -> U256 {
        let edge = U256::from(1) << self.pick(&[0usize, 7, 8, 63, 64, 127, 128, 159, 160, 255]);
        match self.below(6) {
            0 => U256::from(self.below(4)),
            1 => U256::from(self.below(300)),
            2 => edge,
            3 => edge.wrapping_sub(U256::from(1)),
            4 => edge.wrapping_neg(),
            _ => {
                let limbs = [self.next(), self.next(), self.next(), self.next()];
                U256::from_limbs(limbs) >> self.pick(&[0usize, 0, 64, 128, 200])
            }
        }
    }
}

/// Writes programs that mostly make sense, so that they get further than the first instruction.
struct Program<'a> {
    random: &'a mut Random,
    code: Vec<u8>,
    rules: Rules,
}

mod op {
    pub const MSTORE: u8 = 0x52;
    pub const JUMPDEST: u8 = 0x5b;
    pub const RETURN: u8 = 0xf3;
}

impl Program<'_> {
    fn push(&mut self, value: U256) {
        let bytes = value.to_be_bytes_trimmed_vec();
        self.code.push(0x5f + bytes.len() as u8);
        self.code.extend(bytes);
    }

    fn push_small(&mut self, limit: u64) {
        let value = match self.random.below(200) {
            0 => self.random.word(),
            _ => U256::from(self.random.below(limit)),
        };
        self.push(value);
    }

    /// A number on the stack: new, or one that is already there.
    fn operand(&mut self) {
        match self.random.below(8) {
            0 | 1 => self.code.push(0x80 + self.random.below(6) as u8),
            2 => {
                self.push_small(256);
                self.code.push(self.random.pick(&[0x51, 0x54, 0x5c, 0x35]));
            }
            _ => {
                let value = self.random.word();
                self.push(value);
            }
        }
    }

    fn address(&mut self) {
        let address = match self.random.below(10) {
            0..=5 => U256::from(0x1000 + self.random.below(CONTRACTS as u64 + 1)),
            6 | 7 => U256::from(self.random.pick(&[1u64, 2, 3, 4, 5, 6, 7, 8, 9, 0x100])),
            8 => U256::from_be_slice(&SENDER),
            _ => self.random.word(),
        };
        self.push(address);
    }

    /// Offset and length, in the order in which instructions take them.
    fn range(&mut self) {
        self.push_small(200);
        self.push_small(300);
    }

    fn statement(&mut self, depth: u32) {
        match self.random.below(100) {
            // One or two operands, one result.
            0..=29 => {
                self.operand();
                self.operand();
                let instruction = self.random.pick(&[
                    0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x0a, 0x0b, 0x10, 0x11, 0x12, 0x13,
                    0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e,
                ]);
                self.code.push(instruction);
            }
            30..=34 => {
                self.operand();
                self.operand();
                self.operand();
                self.code.push(self.random.pick(&[0x08, 0x09]));
            }
            35..=42 => {
                let instruction = self.random.pick(&[
                    0x30, 0x32, 0x33, 0x34, 0x36, 0x38, 0x3a, 0x3d, 0x41, 0x42, 0x43, 0x44, 0x45,
                    0x46, 0x47, 0x48, 0x58, 0x59, 0x5a, 0x4b,
                ]);
                self.code.push(instruction);
            }
            43..=46 => {
                self.address();
                self.code.push(self.random.pick(&[0x31, 0x3b, 0x3f]));
            }
            47..=50 => {
                self.range();
                self.code.push(0x20);
            }
            51..=56 => {
                self.operand();
                self.push_small(256);
                self.code
                    .push(self.random.pick(&[op::MSTORE, op::MSTORE, 0x53]));
            }
            57..=61 => {
                self.operand();
                self.push_small(4);
                self.code.push(self.random.pick(&[0x55, 0x55, 0x5d]));
            }
            62..=65 => {
                self.push_small(4);
                self.code.push(self.random.pick(&[0x54, 0x5c]));
            }
            66..=69 => {
                self.push_small(100);
                self.push_small(100);
                self.push_small(200);
                let copy = self.random.pick(&[0x37, 0x39, 0x3e, 0x5e]);
                self.code.push(copy);
            }
            70 | 71 => {
                self.push_small(100);
                self.push_small(100);
                self.push_small(200);
                self.address();
                self.code.push(0x3c);
            }
            72..=74 => self.code.push(0x80 + self.random.below(16) as u8),
            75..=77 => self.code.push(0x90 + self.random.below(16) as u8),
            78 => self.code.push(0x50),
            79 | 80 => {
                let topics = self.random.below(5) as u8;
                for _ in 0..topics {
                    self.operand();
                }
                self.range();
                self.code.push(0xa0 + topics);
            }
            81..=88 => self.call(),
            89 | 90 => self.create(),
            91..=94 if depth > 0 => {
                // Skips the statements inside if the operand is not zero.
                self.operand();
                self.code.push(0x61);
                let hole = self.code.len();
                self.code.extend([0, 0, 0x57]);
                for _ in 0..self.random.below(6) {
                    self.statement(depth - 1);
                }
                let target = self.code.len() as u16;
                self.code[hole..hole + 2].copy_from_slice(&target.to_be_bytes());
                self.code.push(op::JUMPDEST);
            }
            95 if self.rules == Rules::Amsterdam => {
                let instruction = self.random.pick(&[0xe6, 0xe7, 0xe8]);
                self.code.push(instruction);
                self.code.push(self.random.next() as u8);
            }
            96 if self.random.one_in(4) => self.code.push(self.random.next() as u8),
            97 if self.random.one_in(4) => {
                self.range();
                self.code.push(self.random.pick(&[op::RETURN, 0xfd]));
            }
            98 if self.random.one_in(6) => {
                self.address();
                self.code.push(0xff);
            }
            _ => self.operand(),
        }
    }

    fn call(&mut self) {
        let instruction = self.random.pick(&[0xf1u8, 0xf1, 0xf2, 0xf4, 0xfa]);
        self.range();
        self.range();
        if instruction == 0xf1 || instruction == 0xf2 {
            let value = if self.random.one_in(3) {
                self.random.below(3)
            } else {
                0
            };
            self.push(U256::from(value));
        }
        self.address();
        match self.random.below(4) {
            0 => self.push_small(30_000),
            1 => self.push_small(300_000),
            _ => self.code.push(0x5a),
        }
        self.code.push(instruction);
    }

    /// Deploys whatever is in memory, or a copy of this code.
    fn create(&mut self) {
        if self.random.one_in(2) {
            self.push_small(200);
            self.push_small(100);
            self.push(U256::ZERO);
            self.code.push(0x39);
        }
        let instruction = self.random.pick(&[0xf0, 0xf5]);
        if instruction == 0xf5 {
            self.push_small(3);
        }
        self.range();
        self.push_small(2);
        self.code.push(instruction);
    }

    /// Returns the top of the stack and all memory, so that nothing stays unseen.
    fn finish(mut self) -> Vec<u8> {
        for slot in 0..4u64 {
            self.push(U256::from(0x200 + 32 * slot));
            self.code.push(op::MSTORE);
        }
        self.push(U256::from(0x280));
        self.push(U256::ZERO);
        self.code.push(op::RETURN);
        self.code
    }
}

fn program(random: &mut Random, rules: Rules) -> Vec<u8> {
    if random.one_in(50) {
        // EIP-7702.
        let mut code = vec![0xef, 0x01, 0x00];
        code.extend(contract(random.below(CONTRACTS as u64) as u8));
        return code;
    }
    let length = 3 + random.below(40);
    let mut program = Program {
        random,
        code: Vec::new(),
        rules,
    };
    // Something to work with.
    for _ in 0..6 {
        let value = program.random.word();
        program.push(value);
    }
    for _ in 0..length {
        program.statement(2);
    }
    program.finish()
}

fn contract(index: u8) -> Address {
    let mut address = [0; 20];
    address[18] = 0x10;
    address[19] = index;
    address
}

/// Returns how the program ended, or what is different.
fn compare(seed: u64) -> Result<String, String> {
    let mut random = Random(seed);
    let rules = random.pick(&[Rules::Osaka, Rules::Amsterdam]);
    let mut world = World::new();
    for index in 0..CONTRACTS {
        let account = FullAccount {
            nonce: 1,
            balance: U256::from(random.below(10)),
            code: program(&mut random, rules),
            storage: (0..random.below(4))
                .map(|slot| (U256::from(slot), random.word()))
                .filter(|(_, value)| !value.is_zero())
                .collect(),
        };
        world.insert(contract(index), account);
    }
    let gas = random.pick(&[30_000, 100_000, 1_000_000, 1 << 24]) + random.below(5000);
    let data: Vec<u8> = (0..random.below(100))
        .map(|_| random.next() as u8)
        .collect();
    let environment = Environment {
        rules,
        chain_id: 1,
        number: 1_000_000,
        timestamp: 1_800_000_000,
        fee_recipient: contract(random.below(8) as u8),
        gas_limit: 60_000_000,
        base_fee: U256::ZERO,
        prev_randao: random.word().to_be_bytes(),
        slot_number: 777,
        blob_base_fee: Some(U256::from(1)),
    };

    let expected = run_revm(&world, &environment, &data, gas);
    let host = MapHost::<false> {
        world: Rc::new(world),
        block_hashes: BTreeMap::new(),
    };
    let message = Message {
        from: SENDER,
        to: Some(contract(0)),
        data,
        gas,
        ..Default::default()
    };
    let output = Evm::new(host, environment)
        .run(message)
        .map_err(|refusal| format!("{refusal:?}"))?;
    let found = (output.outcome, output.data, output.gas_used);
    if found != expected {
        return Err(format!("{rules:?} {found:x?} instead of {expected:x?}"));
    }
    Ok(format!("{rules:?} {:?}", found.0))
}

fn run_revm(
    world: &World,
    environment: &Environment,
    data: &[u8],
    gas: u64,
) -> (Outcome, Vec<u8>, u64) {
    let mut db = CacheDB::new(EmptyDB::default());
    for (address, account) in world {
        let code = Bytecode::new_raw(account.code.clone().into());
        let info = AccountInfo {
            balance: account.balance,
            nonce: account.nonce,
            code_hash: code.hash_slow(),
            code: Some(code),
            ..Default::default()
        };
        db.insert_account_info(address.into(), info);
        for (slot, value) in &account.storage {
            db.insert_account_storage(address.into(), *slot, *value)
                .expect("a map cannot fail");
        }
    }
    let spec = match environment.rules {
        Rules::Osaka => SpecId::OSAKA,
        Rules::Amsterdam => SpecId::AMSTERDAM,
    };
    let mut evm = Context::mainnet()
        .with_db(db)
        .modify_cfg_chained(|config| {
            config.set_spec_and_mainnet_gas_params(spec);
            if spec == SpecId::OSAKA {
                // `eth_call` is not a transaction, so the limit of one does not apply.
                config.tx_gas_limit_cap = Some(u64::MAX);
            }
        })
        .modify_block_chained(|block| {
            block.number = U256::from(environment.number);
            block.timestamp = U256::from(environment.timestamp);
            block.beneficiary = environment.fee_recipient.into();
            block.gas_limit = environment.gas_limit;
            block.basefee = 0;
            block.prevrandao = Some(B256::from(environment.prev_randao));
            block.slot_num = environment.slot_number;
            block.blob_excess_gas_and_price = Some(BlobExcessGasAndPrice {
                excess_blob_gas: 0,
                blob_gasprice: 1,
            });
        })
        .build_mainnet();
    let transaction = TxEnv::builder()
        .caller(SENDER.into())
        .kind(TxKind::Call(contract(0).into()))
        .data(data.to_vec().into())
        .gas_limit(gas)
        .gas_price(0)
        .build()
        .expect("a transaction");
    let result = evm
        .transact(transaction)
        .expect("a valid transaction")
        .result;
    let gas_used = result.tx_gas_used();
    match result {
        ExecutionResult::Success { output, .. } => {
            (Outcome::Returned, output.into_data().to_vec(), gas_used)
        }
        ExecutionResult::Revert { output, .. } => (Outcome::Reverted, output.to_vec(), gas_used),
        ExecutionResult::Halt { .. } => (Outcome::Halted, Vec::new(), gas_used),
    }
}
