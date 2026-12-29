use crate::{boolean, read};
use alloc::vec::Vec;
use ruint::{aliases::U256, uint};
use soroban_sdk::{Bytes, BytesN, Env};

uint! {
    const SECP256K1_ORDER: U256 =
        0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141_U256;
    const SECP256R1_ORDER: U256 =
        0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551_U256;
}

/// Reads a signature's `r` and `s` and brings `s` into the lower half of its range, because
/// Stellar accepts nothing else and Ethereum does. `(r, n - s)` signs the same message for the
/// mirrored point, which the last result tells.
fn signature(input: &[u8], offset: usize, order: U256) -> Option<([u8; 64], bool)> {
    let r = read::<32>(input, offset);
    let mut s = U256::from_be_bytes(read::<32>(input, offset + 32));
    let in_range = |x: U256| !x.is_zero() && x < order;
    if !in_range(U256::from_be_bytes(r)) || !in_range(s) {
        return None;
    }
    let is_high = s > order >> 1;
    if is_high {
        s = order - s;
    }
    let mut signature = [0; 64];
    signature[..32].copy_from_slice(&r);
    signature[32..].copy_from_slice(&s.to_be_bytes::<32>());
    Some((signature, is_high))
}

/// `ECRECOVER`: the address that signed a hash, or nothing.
pub fn recover(env: &Env, input: &[u8]) -> Option<Vec<u8>> {
    let id = match U256::from_be_bytes(read::<32>(input, 32)).try_into() {
        Ok(27u64) => false,
        Ok(28u64) => true,
        _ => return Some(Vec::new()),
    };
    let Some((signature, is_high)) = signature(input, 64, SECP256K1_ORDER) else {
        return Some(Vec::new());
    };
    let key = env.crypto_hazmat().secp256k1_recover(
        &BytesN::from_array(env, &read(input, 0)),
        &BytesN::from_array(env, &signature),
        (id != is_high) as u32,
    );
    // The first byte only says that both coordinates follow.
    let hash = env.crypto().keccak256(&Bytes::from(key).slice(1..));
    let mut address = hash.to_array();
    address[..12].fill(0);
    Some(address.to_vec())
}

/// `P256VERIFY` (EIP-7951): one if the signature is valid, nothing otherwise.
pub fn verify_p256(env: &Env, input: &[u8]) -> Option<Vec<u8>> {
    if input.len() != 160 {
        return Some(Vec::new());
    }
    let Some((signature, _)) = signature(input, 32, SECP256R1_ORDER) else {
        return Some(Vec::new());
    };
    let mut key = [4; 65];
    key[1..].copy_from_slice(&input[96..]);
    env.crypto_hazmat().secp256r1_verify(
        &BytesN::from_array(env, &key),
        &BytesN::from_array(env, &read(input, 0)),
        &BytesN::from_array(env, &signature),
    );
    Some(boolean(true))
}
