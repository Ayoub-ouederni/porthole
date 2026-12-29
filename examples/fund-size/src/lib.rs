//! A Stellar contract that knows how large a token on Ethereum is, because it asks the token.
#![no_std]

use porthole_types::{Call, Outcome, PortholeClient, Proof, Update};
use soroban_sdk::{bytes, contract, contractimpl, symbol_short};
use soroban_sdk::{Address, BytesN, Env, Symbol, Vec, U256};

const PORTHOLE: Symbol = symbol_short!("PORTHOLE");

#[contract]
pub struct FundSize;

#[contractimpl]
impl FundSize {
    pub fn __constructor(env: Env, porthole: Address) {
        env.storage().instance().set(&PORTHOLE, &porthole);
    }

    /// The caller gets `updates`, `block` and `proof` from any Ethereum server.
    /// They need no trust: with a wrong one, this fails.
    pub fn size(
        env: Env,
        token: BytesN<20>,
        updates: Vec<Update>,
        block: u64,
        proof: Proof,
    ) -> U256 {
        let question = Call {
            from: BytesN::from_array(&env, &[0; 20]),
            to: token,
            data: bytes!(&env, 0x18160ddd), // totalSupply()
            gas: 1_000_000,
        };
        let porthole: Address = env.storage().instance().get(&PORTHOLE).unwrap();
        let answer = PortholeClient::new(&env, &porthole)
            .update_and_call(&updates, &block, &question, &proof, &1800);
        assert!(answer.outcome == Outcome::Returned, "the token refuses");
        U256::from_be_bytes(&env, &answer.data)
    }
}
