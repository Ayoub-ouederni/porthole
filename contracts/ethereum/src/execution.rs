//! The execution block header: proven by its Keccak-256 hash, then read field by field.
//! Fields: `ethereum/execution-specs`, `src/ethereum/forks/{osaka,amsterdam}/blocks.py`.

use crate::ssz::{self, Root};
use porthole_proofs::rlp::{self, Items, Malformed};
use porthole_types::{Block, EthereumError as Error, ExecutionProof, Rules};
use soroban_sdk::{BytesN, Env};

/// Comfortably above the largest header of both shapes, about 820 bytes, since `extra_data`
/// holds at most 32 bytes.
const MAX_HEADER_BYTES: usize = 1024;
const MAX_EXTRA_DATA: usize = 32;

struct Fields {
    fee_recipient: [u8; 20],
    state_root: [u8; 32],
    number: u64,
    gas_limit: u64,
    timestamp: u64,
    prev_randao: [u8; 32],
    base_fee: u128,
    rules: Rules,
    slot_number: u64,
}

/// The block whose hash `proof.branch` places at `gindex` under `body_root`.
///
/// The hash is checked first. Once the header is known to be Ethereum's, a shape this client
/// cannot read means its rules are unknown.
pub fn prove(
    env: &Env,
    proof: &ExecutionProof,
    gindex: u32,
    body_root: &Root,
) -> Result<Block, Error> {
    let hash = env.crypto().keccak256(&proof.header).to_array();
    if !ssz::proves(env, hash, &proof.branch, gindex, body_root) {
        return Err(Error::BadExecutionProof);
    }
    let length = proof.header.len() as usize;
    if length > MAX_HEADER_BYTES {
        return Err(Error::UnknownRules);
    }
    let mut buffer = [0; MAX_HEADER_BYTES];
    let header = &mut buffer[..length];
    proof.header.copy_into_slice(header);
    let fields = read(header).map_err(|Malformed| Error::UnknownRules)?;
    Ok(Block {
        number: fields.number,
        hash: BytesN::from_array(env, &hash),
        state_root: BytesN::from_array(env, &fields.state_root),
        timestamp: fields.timestamp,
        fee_recipient: BytesN::from_array(env, &fields.fee_recipient),
        gas_limit: fields.gas_limit,
        base_fee: fields.base_fee,
        prev_randao: BytesN::from_array(env, &fields.prev_randao),
        rules: fields.rules,
        slot_number: fields.slot_number,
        beacon_slot: 0,
        signers: 0,
    })
}

/// 21 fields up to Osaka; Amsterdam appends `block_access_list_hash` (EIP-7928) and
/// `slot_number` (EIP-7843).
fn read(header: &[u8]) -> Result<Fields, Malformed> {
    let mut items = Items(rlp::list(header)?);
    hash(&mut items)?; // parent_hash
    hash(&mut items)?; // ommers_hash
    let fee_recipient = items.take()?.fixed::<20>()?;
    let state_root = items.take()?.fixed::<32>()?;
    hash(&mut items)?; // transactions_root
    hash(&mut items)?; // receipt_root
    items.take()?.fixed::<256>()?; // bloom
    items.take()?.integer::<32>()?; // difficulty
    let number = items.take()?.u64()?;
    let gas_limit = items.take()?.u64()?;
    items.take()?.u64()?; // gas_used
    let timestamp = items.take()?.u64()?;
    if items.take()?.string()?.len() > MAX_EXTRA_DATA {
        return Err(Malformed);
    }
    let prev_randao = items.take()?.fixed::<32>()?;
    items.take()?.fixed::<8>()?; // nonce
    let base_fee = u128::from_be_bytes(items.take()?.integer::<16>()?);
    hash(&mut items)?; // withdrawals_root
    items.take()?.u64()?; // blob_gas_used
    items.take()?.u64()?; // excess_blob_gas
    hash(&mut items)?; // parent_beacon_block_root
    hash(&mut items)?; // requests_hash
    let (rules, slot_number) = if items.is_empty() {
        (Rules::Osaka, 0)
    } else {
        hash(&mut items)?; // block_access_list_hash
        let slot_number = items.take()?.u64()?;
        if !items.is_empty() {
            return Err(Malformed);
        }
        (Rules::Amsterdam, slot_number)
    };
    Ok(Fields {
        fee_recipient,
        state_root,
        number,
        gas_limit,
        timestamp,
        prev_randao,
        base_fee,
        rules,
        slot_number,
    })
}

fn hash(items: &mut Items) -> Result<(), Malformed> {
    items.take()?.fixed::<32>().map(drop)
}
