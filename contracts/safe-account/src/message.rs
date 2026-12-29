//! The message the owners sign, as EIP-712 typed data, and the question to the Safe.
//!
//! ```text
//! domain:  { name: "Porthole", version: "1", chainId }
//! message: StellarApproval { network, account, actions, payload }
//! ```
//!
//! The Safe wraps the hash into a message of its own that contains its address, so an approval of
//! one Safe is worth nothing for another one with the same owners.

use alloc::vec::Vec as List;
use soroban_sdk::{Address, Bytes, BytesN, Env, String, Vec};

const DOMAIN_TYPE: &[u8] = b"EIP712Domain(string name,string version,uint256 chainId)";
const MESSAGE_TYPE: &[u8] =
    b"StellarApproval(string network,string account,string[] actions,bytes32 payload)";

/// `isValidSignature(bytes32,bytes)`. A contract that approves returns the same four bytes.
const IS_VALID_SIGNATURE: [u8; 4] = [0x16, 0x26, 0xba, 0x7e];

/// SHA-256 of the names of Stellar's networks, the only thing a contract can see of them.
const PUBLIC_NETWORK: [u8; 32] = [
    0x7a, 0xc3, 0x39, 0x97, 0x54, 0x4e, 0x31, 0x75, 0xd2, 0x66, 0xbd, 0x02, 0x24, 0x39, 0xb2, 0x2c,
    0xdb, 0x16, 0x50, 0x8c, 0x01, 0x16, 0x3f, 0x26, 0xe5, 0xcb, 0x2a, 0x3e, 0x10, 0x45, 0xa9, 0x79,
];
const TEST_NETWORK: [u8; 32] = [
    0xce, 0xe0, 0x30, 0x2d, 0x59, 0x84, 0x4d, 0x32, 0xbd, 0xca, 0x91, 0x5c, 0x82, 0x03, 0xdd, 0x44,
    0xb3, 0x3f, 0xbb, 0x7e, 0xdc, 0x19, 0x05, 0x1e, 0xa3, 0x7a, 0xbe, 0xdf, 0x28, 0xec, 0xd4, 0x72,
];

pub fn network_name(env: &Env) -> String {
    let id = env.ledger().network_id().to_array();
    String::from_str(
        env,
        match id {
            PUBLIC_NETWORK => "Stellar public network",
            TEST_NETWORK => "Stellar testnet",
            _ => "another Stellar network",
        },
    )
}

/// The hash to approve. `payload` covers the network's id as well.
pub fn hash(
    env: &Env,
    chain_id: u64,
    network: &String,
    account: &Address,
    actions: &Vec<String>,
    payload: &BytesN<32>,
) -> BytesN<32> {
    let mut chain = [0; 32];
    chain[24..].copy_from_slice(&chain_id.to_be_bytes());
    let domain = keccak256(
        env,
        &[
            keccak256(env, DOMAIN_TYPE),
            keccak256(env, b"Porthole"),
            keccak256(env, b"1"),
            chain,
        ]
        .concat(),
    );
    let mut sentences = List::new();
    for action in actions {
        sentences.extend_from_slice(&keccak256(env, &text(&action)));
    }
    let message = keccak256(
        env,
        &[
            keccak256(env, MESSAGE_TYPE),
            keccak256(env, &text(network)),
            keccak256(env, &text(&account.to_string())),
            keccak256(env, &sentences),
            payload.to_array(),
        ]
        .concat(),
    );
    let hash = keccak256(env, &[&[0x19, 0x01], &domain[..], &message[..]].concat());
    BytesN::from_array(env, &hash)
}

/// Ethereum's encoding of a call to `isValidSignature`.
pub fn is_valid_signature(env: &Env, hash: &BytesN<32>, signatures: &Bytes) -> Bytes {
    let mut word = [0; 32];
    let mut data = Bytes::from_array(env, &IS_VALID_SIGNATURE);
    data.extend_from_array(&hash.to_array());
    word[31] = 0x40;
    data.extend_from_array(&word);
    word[28..].copy_from_slice(&signatures.len().to_be_bytes());
    data.extend_from_array(&word);
    data.append(signatures);
    let padding = signatures.len().wrapping_neg() % 32;
    data.extend_from_slice(&[0; 32][..padding as usize]);
    data
}

pub fn is_approval(answer: &Bytes) -> bool {
    let mut expected = [0; 32];
    expected[..4].copy_from_slice(&IS_VALID_SIGNATURE);
    *answer == Bytes::from_array(answer.env(), &expected)
}

fn keccak256(env: &Env, data: &[u8]) -> [u8; 32] {
    let data = Bytes::from_slice(env, data);
    env.crypto().keccak256(&data).to_array()
}

pub fn text(string: &String) -> List<u8> {
    let mut bytes = alloc::vec![0; string.len() as usize];
    string.copy_into_slice(&mut bytes);
    bytes
}
