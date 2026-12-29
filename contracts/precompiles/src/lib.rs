//! Ethereum's built-in contracts ("precompiles"), except the trivial ones.
//!
//! This is a contract of its own for one reason. Stellar's functions stop the whole transaction
//! when a signature or a point is invalid, while on Ethereum that is an ordinary result: a
//! recovery that returns nothing, or a call that fails. Only a call to another contract can fail
//! without taking its caller along, so the caller uses `try_run` and turns the failure into
//! Ethereum's answer.
//!
//! The functions follow <https://github.com/ethereum/execution-specs> and are checked against its
//! official tests. Prices are not charged here but in `porthole-evm`.
#![no_std]

extern crate alloc;

mod blake2f;
mod bls12_381;
mod bn254;
mod modexp;
mod signatures;

use alloc::vec::Vec;
use porthole_types::Precompiles;
use soroban_sdk::{contract, contractimpl, Bytes, Env};

#[contract]
pub struct PrecompilesContract;

#[contractimpl]
impl Precompiles for PrecompilesContract {
    fn run(env: Env, id: u32, input: Bytes) -> Option<Bytes> {
        let input = input.to_alloc_vec();
        let output = match id {
            0x01 => signatures::recover(&env, &input),
            0x03 => Some(ripemd160(&input)),
            0x05 => modexp::run(&input),
            0x06 => bn254::add(&env, &input),
            0x07 => bn254::multiply(&env, &input),
            0x08 => bn254::pairing(&env, &input),
            0x09 => blake2f::run(&input),
            0x0a => bls12_381::point_evaluation(&env, &input),
            0x0b => bls12_381::g1_add(&env, &input),
            0x0c => bls12_381::g1_msm(&env, &input),
            0x0d => bls12_381::g2_add(&env, &input),
            0x0e => bls12_381::g2_msm(&env, &input),
            0x0f => bls12_381::pairing(&env, &input),
            0x10 => bls12_381::map_to_g1(&env, &input),
            0x11 => bls12_381::map_to_g2(&env, &input),
            0x100 => signatures::verify_p256(&env, &input),
            _ => panic!("not a precompile"),
        };
        output.map(|output| Bytes::from_slice(&env, &output))
    }
}

fn ripemd160(input: &[u8]) -> Vec<u8> {
    use ripemd::{Digest, Ripemd160};
    let mut output = [0; 32];
    output[12..].copy_from_slice(&Ripemd160::digest(input));
    output.to_vec()
}

/// The bytes from `offset` on. Precompiles treat missing input as zeros.
fn read<const N: usize>(input: &[u8], offset: usize) -> [u8; N] {
    let mut bytes = [0; N];
    let rest = input.get(offset..).unwrap_or_default();
    let length = rest.len().min(N);
    bytes[..length].copy_from_slice(&rest[..length]);
    bytes
}

/// `true` or `false` as a word.
fn boolean(value: bool) -> Vec<u8> {
    let mut word = [0; 32];
    word[31] = value as u8;
    word.to_vec()
}
