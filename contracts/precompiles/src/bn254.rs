//! The curve of EIP-196 and EIP-197. Stellar encodes its points as Ethereum does and checks them
//! the same way: coordinates below the modulus, on the curve, in the right subgroup.

use crate::{boolean, read};
use alloc::vec::Vec;
use soroban_sdk::crypto::bn254::{Bn254Fr, Bn254G1Affine, Bn254G2Affine};
use soroban_sdk::{Bytes, BytesN, Env, U256};

fn point(env: &Env, input: &[u8], offset: usize) -> Bn254G1Affine {
    Bn254G1Affine::from_bytes(BytesN::from_array(env, &read(input, offset)))
}

pub fn add(env: &Env, input: &[u8]) -> Option<Vec<u8>> {
    let sum = env
        .crypto()
        .bn254()
        .g1_add(&point(env, input, 0), &point(env, input, 64));
    Some(sum.to_array().to_vec())
}

pub fn multiply(env: &Env, input: &[u8]) -> Option<Vec<u8>> {
    let scalar = U256::from_be_bytes(env, &Bytes::from_array(env, &read::<32>(input, 64)));
    let product = env
        .crypto()
        .bn254()
        .g1_mul(&point(env, input, 0), &Bn254Fr::from_u256(scalar));
    Some(product.to_array().to_vec())
}

pub fn pairing(env: &Env, input: &[u8]) -> Option<Vec<u8>> {
    // The product of no pairings is one. Stellar does not take empty lists.
    if input.is_empty() {
        return Some(boolean(true));
    }
    let mut g1 = soroban_sdk::Vec::new(env);
    let mut g2 = soroban_sdk::Vec::new(env);
    for pair in input.chunks(192) {
        g1.push_back(point(env, pair, 0));
        let point = BytesN::from_array(env, &read(pair, 64));
        g2.push_back(Bn254G2Affine::from_bytes(point));
    }
    Some(boolean(env.crypto().bn254().pairing_check(g1, g2)))
}
