//! A host for native runs: state from a map, cryptography from the contract that is deployed.

use alloy_primitives::keccak256;
use porthole_evm::{Account, Address, Code, Hash, Host, U256};
use porthole_precompiles::PrecompilesContract;
use porthole_types::{rejection, PrecompilesClient, Rejection};
use sha2::{Digest, Sha256};
use soroban_sdk::testutils::EnvTestConfig;
use soroban_sdk::{Bytes, Env};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;

/// An account with its code and storage.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct FullAccount {
    pub nonce: u64,
    pub balance: U256,
    pub code: Vec<u8>,
    pub storage: BTreeMap<U256, U256>,
}

impl FullAccount {
    pub fn is_empty(&self) -> bool {
        self.nonce == 0 && self.balance.is_zero() && self.code.is_empty()
    }
}

pub type World = BTreeMap<Address, FullAccount>;

/// `TRANSACTIONS` turns on what only whole transactions have.
pub struct MapHost<const TRANSACTIONS: bool> {
    pub world: Rc<World>,
    pub block_hashes: BTreeMap<u64, Hash>,
}

impl<const TRANSACTIONS: bool> Host for MapHost<TRANSACTIONS> {
    type Error = String;

    const TRANSACTIONS: bool = TRANSACTIONS;

    fn account(&mut self, address: &Address) -> Result<Account, String> {
        Ok(match self.world.get(address) {
            None => Account::default(),
            Some(account) => Account {
                nonce: account.nonce,
                balance: account.balance,
                storage_root: [0; 32],
                code_hash: *keccak256(&account.code),
            },
        })
    }

    fn storage(&mut self, address: &Address, _: &Hash, slot: &U256) -> Result<U256, String> {
        let account = self.world.get(address);
        let value = account.and_then(|account| account.storage.get(slot));
        Ok(value.copied().unwrap_or_default())
    }

    fn code(&mut self, address: &Address, _: &Hash) -> Result<Rc<Code>, String> {
        let account = self
            .world
            .get(address)
            .ok_or("code of an unknown account")?;
        Ok(Rc::new(Code::new(account.code.clone())))
    }

    fn block_hash(&mut self, number: u64) -> Result<Hash, String> {
        Ok(self.block_hashes.get(&number).copied().unwrap_or_default())
    }

    fn keccak256(&mut self, data: &[u8]) -> Hash {
        *keccak256(data)
    }

    fn sha256(&mut self, data: &[u8]) -> Hash {
        Sha256::digest(data).into()
    }

    fn precompile(&mut self, id: u16, input: &[u8]) -> Result<Option<Vec<u8>>, String> {
        run_precompile(id, input)
    }
}

/// Stellar's environment, with the contract in it, and how often it was used.
struct Stellar {
    env: Env,
    contract: soroban_sdk::Address,
    calls: u32,
}

impl Stellar {
    fn new() -> Self {
        let env = Env::new_with_config(EnvTestConfig {
            capture_snapshot_at_drop: false,
        });
        env.cost_estimate().disable_resource_limits();
        env.cost_estimate().budget().reset_unlimited();
        let contract = env.register(PrecompilesContract, ());
        Stellar {
            env,
            contract,
            calls: 0,
        }
    }
}

thread_local! {
    static STELLAR: RefCell<Stellar> = RefCell::new(Stellar::new());
}

pub fn run_precompile(id: u16, input: &[u8]) -> Result<Option<Vec<u8>>, String> {
    STELLAR.with_borrow_mut(|stellar| {
        // Test environments remember every call.
        stellar.calls += 1;
        if stellar.calls % 256 == 0 {
            *stellar = Stellar::new();
        }
        let client = PrecompilesClient::new(&stellar.env, &stellar.contract);
        let input = Bytes::from_slice(&stellar.env, input);
        match (client.try_run(&(id as u32), &input), rejection(id)) {
            (Ok(Ok(output)), _) => Ok(output.map(|output| output.iter().collect())),
            (_, Rejection::Empty) => Ok(Some(Vec::new())),
            (_, Rejection::Failure) => Ok(None),
            (error, Rejection::Impossible) => Err(format!("precompile {id:#x}: {error:?}")),
        }
    })
}
