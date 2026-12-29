//! Ethereum's state, as far as a proof contains it.

use crate::{codes, copy, keccak256};
use alloc::rc::Rc;
use alloc::vec::Vec;
use porthole_evm::table::{Entry, Table};
use porthole_evm::{Account, Address, Code, Hash, Host, U256};
use porthole_proofs::trie::{self, NodeSource, TrieError};
use porthole_proofs::{account::Account as Leaf, rlp};
use porthole_types::{rejection, Missing, PortholeError, PrecompilesClient, Proof, Rejection};
use soroban_sdk::{Bytes, BytesN, Env};

/// EIP-2935: Ethereum itself writes the hash of every block into the storage of this contract,
/// where the last 8191 stay.
const HISTORY: Address = [
    0x00, 0x00, 0xf9, 0x08, 0x27, 0xf1, 0xc5, 0x3a, 0x10, 0xcb, 0x7a, 0x02, 0x33, 0x5b, 0x17, 0x53,
    0x20, 0x00, 0x29, 0x35,
];
const HISTORY_LENGTH: u64 = 8191;

pub struct ProvenState {
    env: Env,
    root: Hash,
    nodes: Nodes,
    codes: Vec<(Hash, Bytes)>,
    stored_codes: soroban_sdk::Vec<BytesN<32>>,
    precompiles: soroban_sdk::Address,
}

/// A node and the hash that the contract computed from it.
struct Node {
    hash: Hash,
    bytes: Vec<u8>,
}

impl Entry for Node {
    fn hash(&self) -> u32 {
        start(&self.hash)
    }
}

struct Nodes(Table<Node>);

impl NodeSource for Nodes {
    fn node(&self, hash: &[u8]) -> Option<&[u8]> {
        let position = self.0.find(start(hash), |node| node.hash == hash)?;
        Some(&self.0.entries[position].bytes)
    }
}

/// The first bytes of a hash are as good as any other hash of it.
fn start(hash: &[u8]) -> u32 {
    u32::from_be_bytes([hash[0], hash[1], hash[2], hash[3]])
}

impl ProvenState {
    pub fn new(env: &Env, root: Hash, proof: Proof, precompiles: soroban_sdk::Address) -> Self {
        let hash = |bytes: &Bytes| env.crypto().keccak256(bytes).to_array();
        let places = (2 * proof.nodes.len() as usize + 2).next_power_of_two();
        let mut nodes = Nodes(Table::new(places));
        for bytes in proof.nodes {
            let hash = hash(&bytes);
            if nodes.node(&hash).is_none() {
                nodes.0.insert(Node {
                    hash,
                    bytes: copy(&bytes),
                });
            }
        }
        ProvenState {
            env: env.clone(),
            root,
            nodes,
            codes: proof
                .codes
                .into_iter()
                .map(|code| (hash(&code), code))
                .collect(),
            stored_codes: proof.stored_codes,
            precompiles,
        }
    }

    /// Tells whoever builds the proof what to add, and fails.
    fn missing<T>(
        &self,
        account: &Address,
        slot: Option<&U256>,
        hash: &Hash,
        error: PortholeError,
    ) -> Result<T, PortholeError> {
        let env = &self.env;
        Missing {
            account: BytesN::from_array(env, account),
            slot: slot.map(|slot| BytesN::from_array(env, &slot.to_be_bytes())),
            hash: BytesN::from_array(env, hash),
        }
        .publish(env);
        Err(error)
    }
}

impl Host for ProvenState {
    type Error = PortholeError;

    fn account(&mut self, address: &Address) -> Result<Account, PortholeError> {
        let key = keccak256(&self.env, address);
        let leaf = match trie::get(&self.nodes, &self.root, &key) {
            Ok(None) => return Ok(Account::default()),
            Ok(Some(leaf)) => Leaf::decode(leaf).map_err(|_| PortholeError::MalformedNode)?,
            Err(TrieError::Malformed) => return Err(PortholeError::MalformedNode),
            Err(TrieError::Missing(hash)) if hash == self.root => {
                return Err(PortholeError::WrongStateRoot)
            }
            Err(TrieError::Missing(hash)) => {
                return self.missing(address, None, &hash, PortholeError::AccountNotProven)
            }
        };
        Ok(Account {
            nonce: leaf.nonce,
            balance: U256::from_be_bytes(leaf.balance),
            storage_root: leaf.storage_root,
            code_hash: leaf.code_hash,
        })
    }

    fn storage(
        &mut self,
        address: &Address,
        root: &Hash,
        slot: &U256,
    ) -> Result<U256, PortholeError> {
        // An account that does not exist has no storage and no root of one.
        if *root == [0; 32] {
            return Ok(U256::ZERO);
        }
        let key = keccak256(&self.env, &slot.to_be_bytes::<32>());
        match trie::get(&self.nodes, root, &key) {
            Ok(None) => Ok(U256::ZERO),
            Ok(Some(leaf)) => match rlp::single(leaf).and_then(|item| item.integer::<32>()) {
                Ok(value) => Ok(U256::from_be_bytes(value)),
                Err(_) => Err(PortholeError::MalformedNode),
            },
            Err(TrieError::Malformed) => Err(PortholeError::MalformedNode),
            Err(TrieError::Missing(hash)) => {
                self.missing(address, Some(slot), &hash, PortholeError::StorageNotProven)
            }
        }
    }

    fn code(&mut self, address: &Address, hash: &Hash) -> Result<Rc<Code>, PortholeError> {
        if let Some((_, code)) = self.codes.iter().find(|(other, _)| other == hash) {
            return Ok(Rc::new(Code::new(copy(code))));
        }
        if self
            .stored_codes
            .contains(BytesN::from_array(&self.env, hash))
        {
            return match codes::load(&self.env, hash) {
                Some(code) => Ok(Rc::new(code)),
                None => Err(PortholeError::CodeNotStored),
            };
        }
        self.missing(address, None, hash, PortholeError::CodeNotProven)
    }

    fn block_hash(&mut self, number: u64) -> Result<Hash, PortholeError> {
        let history = self.account(&HISTORY)?;
        let slot = U256::from(number % HISTORY_LENGTH);
        let hash = self.storage(&HISTORY, &history.storage_root, &slot)?;
        Ok(hash.to_be_bytes())
    }

    fn keccak256(&mut self, data: &[u8]) -> Hash {
        keccak256(&self.env, data)
    }

    fn sha256(&mut self, data: &[u8]) -> Hash {
        let data = Bytes::from_slice(&self.env, data);
        self.env.crypto().sha256(&data).to_array()
    }

    fn precompile(&mut self, id: u16, input: &[u8]) -> Result<Option<Vec<u8>>, PortholeError> {
        let client = PrecompilesClient::new(&self.env, &self.precompiles);
        let input = Bytes::from_slice(&self.env, input);
        // Running out of Stellar's own resources ends the transaction and never gets here.
        match (client.try_run(&(id as u32), &input), rejection(id)) {
            (Ok(Ok(output)), _) => Ok(output.map(|output| copy(&output))),
            (_, Rejection::Empty) => Ok(Some(Vec::new())),
            (_, Rejection::Failure) => Ok(None),
            (_, Rejection::Impossible) => Err(PortholeError::UnsupportedPrecompile),
        }
    }
}
