//! Answers questions to Ethereum contracts inside a Stellar contract.
//!
//! A light client contract says which Ethereum block is final. This contract takes the Ethereum
//! code and the state it reads, both proven against that block's state root, and runs the code.
//! Nobody has to be trusted for the answer except Ethereum's own validators.
//!
//! Nothing here can be changed after deployment: there is no owner and no upgrade.
#![no_std]

extern crate alloc;

mod codes;
mod state;

use alloc::vec::Vec as List;
use porthole_evm::{Environment, Evm, Message, Refusal, U256};
use porthole_types::{
    Answer, Block, Call, EthereumClient, Outcome, Porthole, PortholeError, PrecompilesClient,
    Proof, Rules, Update,
};
use soroban_sdk::{
    contract, contractimpl, contracttype, panic_with_error, Address, Bytes, BytesN, Env, Vec,
};
use state::ProvenState;

/// Kept with the contract itself, for good.
#[contracttype]
enum Setting {
    /// The light client.
    Ethereum,
    Precompiles,
    ChainId,
}

#[contract]
pub struct PortholeContract;

#[contractimpl]
impl PortholeContract {
    /// `ethereum` is the light client to ask for blocks, `precompiles` the contract that runs
    /// Ethereum's built-in functions.
    pub fn __constructor(env: Env, ethereum: Address, precompiles: Address) {
        let config = EthereumClient::new(&env, &ethereum).config();
        // RIPEMD-160 of nothing. A wrong address must fail now: later, a contract that is not
        // there would look like a signature that is not valid.
        let probe = PrecompilesClient::new(&env, &precompiles).run(&3, &Bytes::new(&env));
        assert_eq!(probe.map(|output| output.len()), Some(32));
        let settings = env.storage().instance();
        settings.set(&Setting::Ethereum, &ethereum);
        settings.set(&Setting::Precompiles, &precompiles);
        settings.set(&Setting::ChainId, &config.chain_id);
    }

    /// Address of the light client.
    pub fn ethereum(env: Env) -> Address {
        setting(&env, &Setting::Ethereum)
    }

    pub fn precompiles(env: Env) -> Address {
        setting(&env, &Setting::Precompiles)
    }
}

#[contractimpl]
impl Porthole for PortholeContract {
    fn call(
        env: Env,
        block: u64,
        call: Call,
        proof: Proof,
        max_age: u64,
    ) -> Result<Answer, PortholeError> {
        let client = light_client(&env);
        let block = match block {
            0 => client.latest(),
            number => client.block(&number).ok_or(PortholeError::UnknownBlock)?,
        };
        answer(&env, block, call, proof, max_age)
    }

    fn update_and_call(
        env: Env,
        updates: Vec<Update>,
        block: u64,
        call: Call,
        proof: Proof,
        max_age: u64,
    ) -> Result<Answer, PortholeError> {
        let client = light_client(&env);
        let newest = match client.try_update(&updates) {
            Ok(Ok(newest)) => newest,
            // The light client's own errors are more useful than one that says it failed.
            Err(Ok(error)) => panic_with_error!(&env, error),
            _ => panic!("the light client failed"),
        };
        let block = if block == 0 || block == newest.number {
            newest
        } else {
            client.block(&block).ok_or(PortholeError::UnknownBlock)?
        };
        answer(&env, block, call, proof, max_age)
    }

    fn store_code(env: Env, code: Bytes) -> BytesN<32> {
        codes::store(&env, &code)
    }

    fn has_code(env: Env, hash: BytesN<32>) -> bool {
        codes::has(&env, &hash)
    }

    fn latest(env: Env) -> Block {
        light_client(&env).latest()
    }

    fn chain_id(env: Env) -> u64 {
        setting(&env, &Setting::ChainId)
    }
}

fn setting<T: soroban_sdk::TryFromVal<Env, soroban_sdk::Val>>(env: &Env, key: &Setting) -> T {
    match env.storage().instance().get(key) {
        Some(value) => value,
        None => panic!("the constructor sets everything"),
    }
}

fn light_client(env: &Env) -> EthereumClient<'_> {
    EthereumClient::new(env, &setting(env, &Setting::Ethereum))
}

fn answer(
    env: &Env,
    block: Block,
    call: Call,
    proof: Proof,
    max_age: u64,
) -> Result<Answer, PortholeError> {
    let age = env.ledger().timestamp().saturating_sub(block.timestamp);
    if age > max_age {
        return Err(PortholeError::StateTooOld);
    }
    let environment = Environment {
        rules: match block.rules {
            Rules::Osaka => porthole_evm::Rules::Osaka,
            Rules::Amsterdam => porthole_evm::Rules::Amsterdam,
        },
        chain_id: setting(env, &Setting::ChainId),
        number: block.number,
        timestamp: block.timestamp,
        fee_recipient: block.fee_recipient.to_array(),
        gas_limit: block.gas_limit,
        // Like every Ethereum node in `eth_call`: a question that pays nothing sees no fee.
        base_fee: U256::ZERO,
        prev_randao: block.prev_randao.to_array(),
        slot_number: block.slot_number,
        blob_base_fee: None,
    };
    let message = Message {
        from: call.from.to_array(),
        to: Some(call.to.to_array()),
        data: call.data.to_alloc_vec(),
        gas: call.gas,
        ..Default::default()
    };
    let state = ProvenState::new(
        env,
        block.state_root.to_array(),
        proof,
        setting(env, &Setting::Precompiles),
    );
    let output = Evm::new(state, environment)
        .run(message)
        .map_err(|refusal| match refusal {
            Refusal::Host(error) => error,
            Refusal::BlobBaseFee => PortholeError::UnsupportedInstruction,
            Refusal::TooMuchMemory => PortholeError::TooMuchMemory,
        })?;
    Ok(Answer {
        outcome: match output.outcome {
            porthole_evm::Outcome::Returned => Outcome::Returned,
            porthole_evm::Outcome::Reverted => Outcome::Reverted,
            porthole_evm::Outcome::Halted => Outcome::Halted,
        },
        data: Bytes::from_slice(env, &output.data),
        block: block.number,
        timestamp: block.timestamp,
        gas_used: output.gas_used,
    })
}

/// Keccak-256 of bytes in this contract's memory.
fn keccak256(env: &Env, data: &[u8]) -> [u8; 32] {
    let data = Bytes::from_slice(env, data);
    env.crypto().keccak256(&data).to_array()
}

/// Copies of the host's bytes, for reading them without asking the host every time.
fn copy(bytes: &Bytes) -> List<u8> {
    bytes.to_alloc_vec()
}
