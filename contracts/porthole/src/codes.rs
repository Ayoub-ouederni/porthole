//! Codes that were saved so that proofs need not contain them.

use alloc::vec::Vec;
use porthole_evm::Code;
use soroban_sdk::{contracttype, Bytes, BytesN, Env};

/// Stellar stores at most 64 KiB in one piece and Ethereum's codes will soon be as long as that.
/// So an entry is cut into parts.
#[contracttype]
struct CodePart {
    hash: BytesN<32>,
    part: u32,
}

const PART: usize = 60_000;

/// Saved codes are renewed for as long as Stellar allows, whenever less than this is left.
const LEDGERS_PER_DAY: u32 = 24 * 60 * 60 / 5;
const RENEW_BELOW: u32 = 60 * LEDGERS_PER_DAY;

/// Saves the length of the code, its jump targets, which are expensive to find, and the code.
/// Whoever calls this cannot do harm: the key is the hash of the content.
pub fn store(env: &Env, code: &Bytes) -> BytesN<32> {
    let hash = env.crypto().keccak256(code).to_bytes();
    let code = code.to_alloc_vec();
    let mut entry = Vec::with_capacity(4 + code.len() + code.len() / 8 + 1);
    entry.extend_from_slice(&(code.len() as u32).to_be_bytes());
    entry.extend_from_slice(&Code::find_jump_targets(&code));
    entry.extend_from_slice(&code);
    for (part, bytes) in entry.chunks(PART).enumerate() {
        let key = key(&hash, part);
        let storage = env.storage().persistent();
        storage.set(&key, &Bytes::from_slice(env, bytes));
        storage.extend_ttl(&key, RENEW_BELOW, env.storage().max_ttl());
    }
    hash
}

pub fn has(env: &Env, hash: &BytesN<32>) -> bool {
    env.storage().persistent().has(&key(hash, 0))
}

pub fn load(env: &Env, hash: &[u8; 32]) -> Option<Code> {
    let hash = BytesN::from_array(env, hash);
    let mut entry = load_part(env, &hash, 0)?;
    let (length, _) = entry.split_first_chunk()?;
    let length = u32::from_be_bytes(*length) as usize;
    let targets_end = 4 + length.div_ceil(8);
    while entry.len() < targets_end + length {
        let part = entry.len() / PART;
        entry.extend_from_slice(&load_part(env, &hash, part)?);
    }
    let code = entry.split_off(targets_end);
    entry.drain(..4);
    Some(Code::with_jump_targets(code, entry))
}

fn load_part(env: &Env, hash: &BytesN<32>, part: usize) -> Option<Vec<u8>> {
    let key = key(hash, part);
    let storage = env.storage().persistent();
    let bytes: Bytes = storage.get(&key)?;
    storage.extend_ttl(&key, RENEW_BELOW, env.storage().max_ttl());
    Some(bytes.to_alloc_vec())
}

fn key(hash: &BytesN<32>, part: usize) -> CodePart {
    CodePart {
        hash: hash.clone(),
        part: part as u32,
    }
}

/// Renews the contract itself.
pub fn keep_alive(env: &Env) {
    let instance = env.storage().instance();
    instance.extend_ttl(RENEW_BELOW, env.storage().max_ttl());
}

#[cfg(test)]
mod tests {
    use super::*;
    use soroban_sdk::testutils::storage::Persistent;
    use soroban_sdk::{contract, contractimpl, Env};

    /// Has storage, which is all these tests need.
    #[contract]
    struct Shelf;

    #[contractimpl]
    impl Shelf {}

    /// `PUSH2`, `JUMPDEST` twice and other bytes, so that some targets are only data.
    fn long_code(length: usize) -> Vec<u8> {
        (0..length)
            .map(|i| [0x61, 0x5b, 0x5b, 0x5b, 0x01, 0x7f][i % 6])
            .collect()
    }

    #[test]
    fn codes_come_back_as_they_were() {
        let env = Env::default();
        let shelf = env.register(Shelf, ());
        // Around the size of a part, and the longest code Ethereum will allow.
        for length in [0, 1, 33, 53_000, 53_329, 53_330, 53_331, 60_000, 65_536] {
            let code = long_code(length);
            env.as_contract(&shelf, || {
                let hash = store(&env, &Bytes::from_slice(&env, &code));
                assert!(has(&env, &hash));
                let loaded = load(&env, &hash.to_array()).expect("a stored code");
                assert_eq!(loaded.bytes(), code);
                let fresh = Code::new(code);
                for position in 0..length {
                    assert_eq!(
                        loaded.is_jump_target(position),
                        fresh.is_jump_target(position)
                    );
                }
                let ttl = env.storage().persistent().get_ttl(&key(&hash, 0));
                assert_eq!(ttl, env.storage().max_ttl());
            });
        }
    }

    #[test]
    fn unknown_codes_are_not_found() {
        let env = Env::default();
        let shelf = env.register(Shelf, ());
        env.as_contract(&shelf, || {
            assert!(load(&env, &[7; 32]).is_none());
            assert!(!has(&env, &BytesN::from_array(&env, &[7; 32])));
        });
    }
}
