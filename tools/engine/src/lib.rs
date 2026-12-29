//! Stellar's contract host (`soroban-env-host`, the code validators run), compiled to WebAssembly.
//!
//! It takes ledger entries and one host function call, and returns what the network would have
//! returned, including the instructions spent. That lets the demo replay recorded calls against
//! the real compiled contracts without any network.

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use soroban_env_host::budget::{AsBudget, Budget};
use soroban_env_host::e2e_invoke::{
    invoke_host_function_in_recording_mode, RecordingInvocationAuthMode,
    RecordingInvocationAuthParams,
};
use soroban_env_host::storage::{EntryWithLiveUntil, SnapshotSource};
use soroban_env_host::xdr::{
    AccountId, ConfigSettingEntry, ContractCostParams, HostFunction, LedgerEntry, LedgerKey,
    Limits, ReadXdr, SorobanAuthorizationEntry, WriteXdr,
};
use soroban_env_host::{HostError, LedgerInfo};
use std::collections::BTreeMap;
use std::rc::Rc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    ledger: Ledger,
    max_instructions: u64,
    max_memory: u64,
    /// The network's cost parameters, as `ConfigSettingEntry` XDR.
    cpu_costs: String,
    memory_costs: String,
    /// `LedgerEntry` XDR and the ledger until which it lives.
    entries: Vec<(String, Option<u32>)>,
    host_function: String,
    source: String,
    /// Signed authorizations. When absent, the call records what it would need.
    auth: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Ledger {
    protocol: u32,
    sequence: u32,
    timestamp: u64,
    network_id: String,
    base_reserve: u32,
    min_temporary_ttl: u32,
    min_persistent_ttl: u32,
    max_ttl: u32,
}

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Response {
    /// Return value as `ScVal` XDR.
    result: Option<String>,
    error: Option<String>,
    /// `DiagnosticEvent` XDR, contract events included.
    events: Vec<String>,
    auth: Vec<String>,
    changes: Vec<Change>,
    footprint: Vec<String>,
    instructions: u64,
    memory: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Change {
    key: String,
    /// `LedgerEntry` XDR. Absent when the entry was removed or only its lifetime changed.
    entry: Option<String>,
    read_only: bool,
    live_until: Option<u32>,
}

type Failure = Box<dyn std::error::Error>;

fn decode<T: ReadXdr>(text: &str) -> Result<T, Failure> {
    Ok(T::from_xdr(STANDARD.decode(text)?, Limits::none())?)
}

fn encode<T: WriteXdr>(value: &T) -> Result<String, Failure> {
    Ok(STANDARD.encode(value.to_xdr(Limits::none())?))
}

struct Snapshot(BTreeMap<LedgerKey, EntryWithLiveUntil>);

impl SnapshotSource for Snapshot {
    fn get(&self, key: &Rc<LedgerKey>) -> Result<Option<EntryWithLiveUntil>, HostError> {
        Ok(self.0.get(key.as_ref()).cloned())
    }
}

fn costs(text: &str) -> Result<ContractCostParams, Failure> {
    match decode(text)? {
        ConfigSettingEntry::ContractCostParamsCpuInstructions(params)
        | ConfigSettingEntry::ContractCostParamsMemoryBytes(params) => Ok(params),
        _ => Err("not a cost setting".into()),
    }
}

fn run(request: &[u8]) -> Result<Response, Failure> {
    let request: Request = serde_json::from_slice(request)?;
    let mut entries = BTreeMap::new();
    for (entry, live_until) in &request.entries {
        let entry: LedgerEntry = decode(entry)?;
        entries.insert(entry.to_key(), (Rc::new(entry), *live_until));
    }
    let budget = Budget::try_from_configs(
        request.max_instructions,
        request.max_memory,
        costs(&request.cpu_costs)?,
        costs(&request.memory_costs)?,
    )
    .map_err(|error| format!("{error:?}"))?;
    let auth = match &request.auth {
        Some(signed) => RecordingInvocationAuthMode::Enforcing(
            signed
                .iter()
                .map(|entry| decode::<SorobanAuthorizationEntry>(entry))
                .collect::<Result<_, _>>()?,
        ),
        None => RecordingInvocationAuthMode::Recording(RecordingInvocationAuthParams {
            disable_non_root_auth: false,
            use_address_v2: true,
        }),
    };
    let ledger = request.ledger;
    let mut events = Vec::new();
    let outcome = invoke_host_function_in_recording_mode(
        &budget,
        true,
        &decode::<HostFunction>(&request.host_function)?,
        &decode::<AccountId>(&request.source)?,
        auth,
        LedgerInfo {
            protocol_version: ledger.protocol,
            sequence_number: ledger.sequence,
            timestamp: ledger.timestamp,
            network_id: hex::decode(&ledger.network_id)?
                .try_into()
                .map_err(|_| "the network id has 32 bytes")?,
            base_reserve: ledger.base_reserve,
            min_temp_entry_ttl: ledger.min_temporary_ttl,
            min_persistent_entry_ttl: ledger.min_persistent_ttl,
            max_entry_ttl: ledger.max_ttl,
        },
        Rc::new(Snapshot(entries)),
        [0; 32],
        &mut events,
    )
    .map_err(|error| format!("{error:?}"))?;

    let mut response = Response {
        instructions: budget.as_budget().get_cpu_insns_consumed()?,
        memory: budget.as_budget().get_mem_bytes_consumed()?,
        ..Response::default()
    };
    for event in &events {
        response.events.push(encode(event)?);
    }
    match outcome.invoke_result {
        Ok(value) => response.result = Some(encode(&value)?),
        Err(error) => response.error = Some(format!("{:?}", error.error)),
    }
    for entry in &outcome.auth {
        response.auth.push(encode(entry)?);
    }
    let footprint = &outcome.resources.footprint;
    for key in footprint
        .read_only
        .iter()
        .chain(footprint.read_write.iter())
    {
        response.footprint.push(encode(key)?);
    }
    for change in outcome.ledger_changes {
        response.changes.push(Change {
            key: STANDARD.encode(change.encoded_key),
            entry: change.encoded_new_value.map(|value| STANDARD.encode(value)),
            read_only: change.read_only,
            live_until: change.ttl_change.map(|ttl| ttl.new_live_until_ledger),
        });
    }
    Ok(response)
}

/// Runs one request, JSON in and JSON out.
pub fn invoke(request: &[u8]) -> Vec<u8> {
    let response = run(request).unwrap_or_else(|failure| Response {
        error: Some(format!("engine: {failure}")),
        ..Response::default()
    });
    serde_json::to_vec(&response).expect("strings and numbers always serialize")
}

/// Gives the caller a buffer to write a request into.
#[no_mangle]
pub extern "C" fn allocate(length: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; length].into_boxed_slice()).cast()
}

/// Consumes a buffer from [`allocate`] and returns the response, preceded by its length as four
/// little-endian bytes. Release it with [`release`].
///
/// # Safety
/// `request` must come from `allocate(length)` and must not be used afterwards.
#[no_mangle]
pub unsafe extern "C" fn simulate(request: *mut u8, length: usize) -> *mut u8 {
    let request = Box::from_raw(std::ptr::slice_from_raw_parts_mut(request, length));
    let response = invoke(&request);
    let mut framed = (response.len() as u32).to_le_bytes().to_vec();
    framed.extend_from_slice(&response);
    Box::into_raw(framed.into_boxed_slice()).cast()
}

/// # Safety
/// `pointer` must come from [`simulate`], and `length` must include its four length bytes.
#[no_mangle]
pub unsafe extern "C" fn release(pointer: *mut u8, length: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(
        pointer, length,
    )));
}
