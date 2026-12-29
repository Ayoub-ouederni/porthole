//! Reading Ethereum's JSON, where every number and byte string is hexadecimal text.

use crate::host::{FullAccount, World};
use porthole_evm::U256;
use serde_json::Value;

pub fn bytes(value: &Value) -> Vec<u8> {
    let text = value.as_str().unwrap_or_default();
    alloy_primitives::hex::decode(text).expect("hexadecimal bytes")
}

pub fn fixed<const N: usize>(value: &Value) -> [u8; N] {
    bytes(value).try_into().expect("bytes of a fixed length")
}

/// Zero if the value is missing.
pub fn word(value: &Value) -> U256 {
    match value.as_str() {
        None => U256::ZERO,
        Some(text) => parse_word(text),
    }
}

fn parse_word(text: &str) -> U256 {
    let digits = text.strip_prefix("0x").unwrap_or(text);
    U256::from_str_radix(if digits.is_empty() { "0" } else { digits }, 16).expect("a number")
}

pub fn number(value: &Value) -> u64 {
    word(value).try_into().expect("a 64-bit number")
}

pub fn world(value: &Value) -> World {
    let accounts = value.as_object().expect("accounts").iter();
    accounts
        .map(|(address, account)| {
            let storage = account["storage"].as_object().expect("storage").iter();
            let account = FullAccount {
                nonce: number(&account["nonce"]),
                balance: word(&account["balance"]),
                code: bytes(&account["code"]),
                storage: storage
                    .map(|(slot, value)| (parse_word(slot), word(value)))
                    .filter(|(_, value)| !value.is_zero())
                    .collect(),
            };
            (fixed(&Value::from(address.as_str())), account)
        })
        .collect()
}
