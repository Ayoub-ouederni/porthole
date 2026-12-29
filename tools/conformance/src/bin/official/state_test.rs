//! One official state test: a transaction, the state before it, and what must come out.

use alloy_primitives::keccak256;
use conformance::host::{run_precompile, MapHost, World};
use conformance::json::{bytes, fixed, number, word, world};
use porthole_evm::{
    Address, Authorization, Environment, Evm, Log, Message, Outcome, Refusal, Rules, U256,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::rc::Rc;

pub enum Verdict {
    Passed,
    /// The transaction is invalid and never reaches the machine.
    Invalid,
    Refused(String),
    Failed(String),
}

/// Runs one case of a test for one fork.
pub fn run(test: &Value, rules: Rules, fork: &str, case: &Value) -> Verdict {
    if case.get("expectException").is_some() {
        return Verdict::Invalid;
    }
    let mut world = world(&test["pre"]);
    let env = &test["env"];
    let transaction = &test["transaction"];
    let pick = |field: &str, index: &str| {
        let position = number_or_integer(&case["indexes"][index]);
        &transaction[field][position]
    };

    let base_fee = word(&env["currentBaseFee"]);
    let gas_price = match transaction.get("maxFeePerGas") {
        None => word(&transaction["gasPrice"]),
        Some(fee) => word(fee).min(base_fee + word(&transaction["maxPriorityFeePerGas"])),
    };
    let blob_base_fee = blob_base_fee(
        number(&env["currentExcessBlobGas"]),
        number(&test["config"]["blobSchedule"][fork]["baseFeeUpdateFraction"]),
    );
    let blob_hashes: Vec<_> = list(&transaction["blobVersionedHashes"])
        .iter()
        .map(fixed::<32>)
        .collect();
    let chain_id = number(&test["config"]["chainid"]);
    let from: Address = fixed(&transaction["sender"]);
    let gas = number(pick("gasLimit", "gas"));
    let to = bytes(&transaction["to"]);
    let access_list = match transaction.get("accessLists") {
        Some(_) => list(pick("accessLists", "data")),
        None => &[],
    };
    let message = Message {
        from,
        to: (!to.is_empty()).then(|| to.try_into().expect("an address")),
        value: word(pick("value", "value")),
        data: bytes(pick("data", "data")),
        gas,
        gas_price,
        access_list: access_list
            .iter()
            .map(|entry| {
                let slots = list(&entry["storageKeys"]).iter().map(fixed).collect();
                (fixed(&entry["address"]), slots)
            })
            .collect(),
        authorizations: list(&transaction["authorizationList"])
            .iter()
            .map(|entry| authorization(entry, chain_id))
            .collect(),
        blob_hashes,
    };

    // The sender pays for all gas first and gets the rest back.
    let blob_gas = U256::from(message.blob_hashes.len() << 17);
    let sender = world.entry(from).or_default();
    sender.balance -= U256::from(gas) * gas_price + blob_gas * blob_base_fee;

    let environment = Environment {
        rules,
        chain_id,
        number: number(&env["currentNumber"]),
        timestamp: number(&env["currentTimestamp"]),
        fee_recipient: fixed(&env["currentCoinbase"]),
        gas_limit: number(&env["currentGasLimit"]),
        base_fee,
        prev_randao: word(&env["currentRandom"]).to_be_bytes(),
        slot_number: number(&env["slotNumber"]),
        blob_base_fee: Some(blob_base_fee),
    };
    let host = MapHost::<true> {
        world: Rc::new(world.clone()),
        block_hashes: match env["blockHashes"].as_object() {
            None => BTreeMap::new(),
            Some(hashes) => hashes
                .iter()
                .map(|(block, hash)| (number(&Value::from(block.as_str())), fixed(hash)))
                .collect(),
        },
    };
    let fee_recipient = environment.fee_recipient;
    let mut evm = Evm::new(host, environment);
    let output = match evm.run(message) {
        Ok(output) => output,
        Err(Refusal::Host(reason)) => return Verdict::Refused(reason),
        Err(refusal) => return Verdict::Refused(format!("{refusal:?}")),
    };

    let destroyed = apply(&evm, &mut world);
    let unused = U256::from(gas - output.gas_used);
    world.entry(from).or_default().balance += unused * gas_price;
    let tip = U256::from(output.gas_used) * (gas_price - base_fee);
    world.entry(fee_recipient).or_default().balance += tip;
    for address in destroyed {
        let account = world.entry(address).or_default();
        account.nonce = 0;
        account.code.clear();
        account.storage.clear();
        if rules == Rules::Osaka {
            account.balance = U256::ZERO;
        }
    }

    let receipt = &case["receipt"];
    let gas_used = number(&receipt["cumulativeGasUsed"]);
    if output.gas_used != gas_used {
        return Verdict::Failed(format!("gas {} instead of {gas_used}", output.gas_used));
    }
    if (output.outcome == Outcome::Returned) != receipt["status"].as_bool().expect("a status") {
        return Verdict::Failed(format!("outcome {:?}", output.outcome));
    }
    let logs: Vec<Log> = list(&receipt["logs"])
        .iter()
        .map(|log| Log {
            address: fixed(&log["address"]),
            topics: list(&log["topics"]).iter().map(fixed).collect(),
            data: bytes(&log["data"]),
        })
        .collect();
    if evm.logs() != logs {
        return Verdict::Failed("logs".into());
    }
    let mut expected = self::world(&case["state"]);
    world.retain(|_, account| !account.is_empty());
    expected.retain(|_, account| !account.is_empty());
    if world != expected {
        return Verdict::Failed(first_difference(&world, &expected));
    }
    Verdict::Passed
}

/// Writes the machine's changes into the world and returns the accounts that must go.
fn apply(evm: &Evm<MapHost<true>>, world: &mut World) -> Vec<Address> {
    let mut destroyed = Vec::new();
    for (position, state) in evm.accounts().iter().enumerate() {
        if !state.is_loaded() {
            continue;
        }
        let account = world.entry(state.address).or_default();
        account.nonce = state.account.nonce;
        account.balance = state.account.balance;
        if let Some(code) = state.code() {
            account.code = code.bytes().to_vec();
        }
        if state.created {
            account.storage.clear();
        }
        for (slot, _, value) in evm.slots(position) {
            if value.is_zero() {
                account.storage.remove(&slot);
            } else {
                account.storage.insert(slot, value);
            }
        }
        if state.destroyed {
            destroyed.push(state.address);
        }
    }
    destroyed
}

/// EIP-7702: `keccak256(5 || rlp([chain, delegate, nonce]))` must be signed by the account.
fn authorization(entry: &Value, chain_id: u64) -> Authorization {
    let chain = word(&entry["chainId"]);
    let delegate: Address = fixed(&entry["address"]);
    let nonce = word(&entry["nonce"]);
    let mut fields = Vec::new();
    for field in [
        &chain.to_be_bytes_trimmed_vec()[..],
        &delegate[..],
        &nonce.to_be_bytes_trimmed_vec()[..],
    ] {
        if !matches!(field, [byte] if *byte < 0x80) {
            fields.push(0x80 + field.len() as u8);
        }
        fields.extend_from_slice(field);
    }
    let mut signed = vec![5, 0xc0 + fields.len() as u8];
    if fields.len() > 55 {
        signed = vec![5, 0xf8, fields.len() as u8];
    }
    signed.extend_from_slice(&fields);

    let parity = word(entry.get("yParity").unwrap_or(&entry["v"]));
    let s = word(&entry["s"]);
    // Half the order of secp256k1.
    let limit = U256::from_limbs([
        0xdfe9_2f46_681b_20a0,
        0x5d57_6e73_57a4_501d,
        0xffff_ffff_ffff_ffff,
        0x7fff_ffff_ffff_ffff,
    ]);
    let is_valid =
        parity <= U256::from(1) && s <= limit && (chain.is_zero() || chain == U256::from(chain_id));
    let mut input = keccak256(&signed).to_vec();
    input.extend_from_slice(&(parity.wrapping_add(U256::from(27))).to_be_bytes::<32>());
    input.extend_from_slice(&word(&entry["r"]).to_be_bytes::<32>());
    input.extend_from_slice(&s.to_be_bytes::<32>());
    let signer = run_precompile(1, &input)
        .expect("a recovery")
        .expect("an output");
    Authorization {
        authority: (is_valid && !signer.is_empty())
            .then(|| signer[12..].try_into().expect("an address")),
        delegate,
        nonce: nonce.try_into().unwrap_or(u64::MAX),
    }
}

/// EIP-4844: `e ^ (excess / fraction)`, approximated in whole numbers.
fn blob_base_fee(excess: u64, fraction: u64) -> U256 {
    let (excess, fraction) = (U256::from(excess), U256::from(fraction));
    let mut term = fraction;
    let mut sum = U256::ZERO;
    let mut i = U256::from(1);
    while !term.is_zero() {
        sum += term;
        term = term * excess / (fraction * i);
        i += U256::from(1);
    }
    sum / fraction
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn number_or_integer(value: &Value) -> usize {
    value.as_u64().expect("an index") as usize
}

fn first_difference(found: &World, expected: &World) -> String {
    for (address, account) in expected {
        let other = found.get(address);
        if other != Some(account) {
            let address = alloy_primitives::hex::encode(address);
            return format!("{address}: {other:?} instead of {account:?}");
        }
    }
    let extra = found.iter().find(|entry| !expected.contains_key(entry.0));
    format!("{extra:?} should not exist")
}
