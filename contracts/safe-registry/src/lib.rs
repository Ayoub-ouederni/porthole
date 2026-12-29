//! Gives every Safe on Ethereum one Stellar account, at an address that follows from the Safe's.
//!
//! The address can be computed, and even be paid, before the account is open. Anybody may open
//! it: the only thing the caller chooses is which Safe, and only that Safe controls the account.
#![no_std]

use soroban_sdk::{contract, contractimpl, contracttype, Address, BytesN, ContractExecutable, Env};

#[contracttype]
enum Setting {
    /// The contract that new accounts ask about Ethereum.
    Porthole,
    /// Hash of the account contract.
    Account,
}

#[contract]
pub struct SafeRegistry;

#[contractimpl]
impl SafeRegistry {
    pub fn __constructor(env: Env, porthole: Address, account: BytesN<32>) {
        env.storage().instance().set(&Setting::Porthole, &porthole);
        env.storage().instance().set(&Setting::Account, &account);
    }

    /// Opens the account of a Safe, unless it is open already, and returns its address.
    pub fn open(env: Env, safe: BytesN<20>) -> Address {
        let instance = env.storage().instance();
        instance.extend_ttl(env.storage().max_ttl() / 2, env.storage().max_ttl());
        let address = Self::address(env.clone(), safe.clone());
        if address.exists() {
            return address;
        }
        let (Some(porthole), Some(account)) = (
            instance.get::<_, Address>(&Setting::Porthole),
            instance.get::<_, BytesN<32>>(&Setting::Account),
        ) else {
            panic!("the constructor sets both");
        };
        env.deployer()
            .with_current_contract(salt(&env, &safe))
            .deploy_contract(ContractExecutable::Wasm(account), (safe, porthole))
    }

    /// Where the account of a Safe is, or will be.
    pub fn address(env: Env, safe: BytesN<20>) -> Address {
        env.deployer()
            .with_current_contract(salt(&env, &safe))
            .deployed_address()
    }
}

/// The Safe's address, padded with zeros in front like Ethereum does it.
fn salt(env: &Env, safe: &BytesN<20>) -> BytesN<32> {
    let mut salt = [0; 32];
    salt[12..].copy_from_slice(&safe.to_array());
    BytesN::from_array(env, &salt)
}
