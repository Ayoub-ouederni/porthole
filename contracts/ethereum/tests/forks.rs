//! Follows generalized indices through `BeaconState` and `BeaconBlockBody` as consensus-specs
//! v1.7.3 defines them for Fulu and Gloas, to check where an index of one fork lands in the
//! containers of the other. `src/forks.rs` relies on these landings.

use Shape::*;

#[derive(Clone, Copy)]
enum Shape {
    /// One chunk of data: an integer, a version, a short bit vector, an address.
    Data,
    /// A `Root`, `Hash32` or `Bytes32` that a protocol rule fills in.
    Hash,
    /// 32 bytes that whoever proposes a block may choose freely, such as `graffiti`.
    Chosen,
    /// The root of a composite value whose inside does not matter here.
    Object,
    /// Bytes longer than a chunk, such as a BLS key.
    Bytes(u64),
    Container(&'static [(&'static str, Shape)]),
    /// EIP-7495, with every field active as EIP-7688 starts them.
    Progressive(&'static [(&'static str, Shape)]),
    Vector(&'static Shape, u64),
    /// Basic values packed into this many chunks.
    Packed(u64),
    List(&'static Shape, u64),
    /// A list of basic values that fills at most this many chunks.
    PackedList(u64),
    /// EIP-7916.
    ProgressiveList(&'static Shape),
    ProgressivePacked,
}

#[derive(Debug, PartialEq, Eq)]
enum Landing {
    /// The index names this node.
    On(String),
    /// The index goes this many levels below a chunk of data, which hashes nothing.
    Below(String, usize),
    /// The index goes below the root of a value: the walk would have to open that value too.
    BelowRoot(String, usize),
}

struct Path {
    bits: Vec<bool>,
    next: usize,
}

impl Path {
    fn of(gindex: u64) -> Self {
        let depth = 63 - gindex.leading_zeros() as usize;
        let bits = (0..depth)
            .rev()
            .map(|bit| (gindex >> bit) & 1 == 1)
            .collect();
        Path { bits, next: 0 }
    }

    fn remaining(&self) -> usize {
        self.bits.len() - self.next
    }

    fn take(&mut self, count: usize) -> u64 {
        let value = self.bits[self.next..self.next + count]
            .iter()
            .fold(0, |value, &bit| value << 1 | bit as u64);
        self.next += count;
        value
    }
}

fn walk(shape: Shape, name: &str, path: &mut Path) -> Landing {
    if path.remaining() == 0 {
        return Landing::On(name.to_string());
    }
    match shape {
        Data | Chosen => Landing::Below(name.to_string(), path.remaining()),
        Hash | Object => Landing::BelowRoot(name.to_string(), path.remaining()),
        Bytes(length) => tree(name, path, length.div_ceil(32), &mut |index, path| {
            walk(Data, &format!("{name}[chunk {index}]"), path)
        }),
        Container(fields) => tree(name, path, fields.len() as u64, &mut |index, path| {
            let (field, shape) = fields[index as usize];
            walk(shape, &join(name, field), path)
        }),
        Progressive(fields) => {
            if path.take(1) == 1 {
                return walk(Data, &join(name, "active_fields"), path);
            }
            progressive(name, path, fields.len() as u64, &mut |index, path| {
                let (field, shape) = fields[index as usize];
                walk(shape, &join(name, field), path)
            })
        }
        Vector(element, length) => tree(name, path, length, &mut |index, path| {
            walk(*element, &format!("{name}[{index}]"), path)
        }),
        Packed(chunks) => tree(name, path, chunks, &mut |index, path| {
            walk(Data, &format!("{name}[chunk {index}]"), path)
        }),
        List(element, limit) => {
            if path.take(1) == 1 {
                return walk(Data, &join(name, "length"), path);
            }
            tree(name, path, limit, &mut |index, path| {
                walk(*element, &format!("{name}[{index}]"), path)
            })
        }
        PackedList(chunks) => {
            if path.take(1) == 1 {
                return walk(Data, &join(name, "length"), path);
            }
            tree(name, path, chunks, &mut |index, path| {
                walk(Data, &format!("{name}[chunk {index}]"), path)
            })
        }
        ProgressiveList(element) => {
            if path.take(1) == 1 {
                return walk(Data, &join(name, "length"), path);
            }
            progressive(name, path, u64::MAX, &mut |index, path| {
                walk(*element, &format!("{name}[{index}]"), path)
            })
        }
        ProgressivePacked => {
            if path.take(1) == 1 {
                return walk(Data, &join(name, "length"), path);
            }
            progressive(name, path, u64::MAX, &mut |index, path| {
                walk(Data, &format!("{name}[chunk {index}]"), path)
            })
        }
    }
}

fn join(name: &str, field: &str) -> String {
    if name.is_empty() {
        field.to_string()
    } else {
        format!("{name}.{field}")
    }
}

/// A binary tree over `count` leaves, padded with zero chunks to a power of two.
fn tree(
    name: &str,
    path: &mut Path,
    count: u64,
    leaf: &mut dyn FnMut(u64, &mut Path) -> Landing,
) -> Landing {
    let depth = count.next_power_of_two().trailing_zeros() as usize;
    if path.remaining() < depth {
        let levels = path.remaining();
        let index = path.take(levels);
        return Landing::On(format!("{}({levels}, {index})", prefix(name)));
    }
    let index = path.take(depth);
    if index < count {
        leaf(index, path)
    } else {
        walk(Data, &format!("{}padding {index}", prefix(name)), path)
    }
}

/// EIP-7916: a subtree of 1 leaf, then of 4, of 16 and so on, each beside the rest.
fn progressive(
    name: &str,
    path: &mut Path,
    count: u64,
    leaf: &mut dyn FnMut(u64, &mut Path) -> Landing,
) -> Landing {
    let (mut start, mut width) = (0u64, 1u64);
    loop {
        if path.remaining() == 0 {
            return Landing::On(format!("{}(from {start})", prefix(name)));
        }
        if start >= count {
            return walk(Data, &format!("{}empty from {start}", prefix(name)), path);
        }
        if path.take(1) == 0 {
            return tree(name, path, width, &mut |index, path| {
                if start + index < count {
                    leaf(start + index, path)
                } else {
                    walk(
                        Data,
                        &format!("{}padding {}", prefix(name), start + index),
                        path,
                    )
                }
            });
        }
        start += width;
        width *= 4;
    }
}

fn prefix(name: &str) -> String {
    if name.is_empty() {
        String::new()
    } else {
        format!("{name}.")
    }
}

fn land(shape: Shape, gindex: u64) -> Landing {
    walk(shape, "", &mut Path::of(gindex))
}

fn on(name: &str) -> Landing {
    Landing::On(name.to_string())
}

const KEY: Shape = Bytes(48);
const SIGNATURE: Shape = Bytes(96);
static HASH: Shape = Hash;
static OBJECT: Shape = Object;
static PUBKEY: Shape = KEY;
static CHECKPOINT: Shape = Container(&[("epoch", Data), ("root", Hash)]);
static FORK: Shape = Container(&[
    ("previous_version", Data),
    ("current_version", Data),
    ("epoch", Data),
]);
static HEADER: Shape = Container(&[
    ("slot", Data),
    ("proposer_index", Data),
    ("parent_root", Hash),
    ("state_root", Hash),
    ("body_root", Hash),
]);
static ETH1_DATA: Shape = Container(&[
    ("deposit_root", Hash),
    ("deposit_count", Data),
    ("block_hash", Hash),
]);
static SYNC_COMMITTEE: Shape =
    Container(&[("pubkeys", Vector(&PUBKEY, 512)), ("aggregate_pubkey", KEY)]);
static SYNC_AGGREGATE: Shape = Container(&[
    ("sync_committee_bits", Packed(2)),
    ("sync_committee_signature", SIGNATURE),
]);
static HISTORICAL_SUMMARY: Shape =
    Container(&[("block_summary_root", Hash), ("state_summary_root", Hash)]);
static DEPOSIT_DATA: Shape = Container(&[
    ("pubkey", KEY),
    ("withdrawal_credentials", Chosen),
    ("amount", Data),
    ("signature", SIGNATURE),
]);
static DEPOSIT: Shape = Container(&[("proof", Vector(&HASH, 33)), ("data", DEPOSIT_DATA)]);
static EXECUTION_PAYLOAD: Shape = Container(&[
    ("parent_hash", Hash),
    ("fee_recipient", Chosen),
    ("state_root", Hash),
    ("receipts_root", Hash),
    ("logs_bloom", Bytes(256)),
    ("prev_randao", Hash),
    ("block_number", Data),
    ("gas_limit", Data),
    ("gas_used", Data),
    ("timestamp", Data),
    ("extra_data", PackedList(1)),
    ("base_fee_per_gas", Data),
    ("block_hash", Hash),
    ("transactions", List(&OBJECT, 1 << 20)),
    ("withdrawals", List(&OBJECT, 16)),
    ("blob_gas_used", Data),
    ("excess_blob_gas", Data),
]);
static BID: Shape = Progressive(&[
    ("parent_block_hash", Hash),
    ("parent_block_root", Hash),
    // A builder may name any hash here and never reveal the payload.
    ("block_hash", Chosen),
    ("prev_randao", Hash),
    ("fee_recipient", Chosen),
    ("gas_limit", Data),
    ("builder_index", Data),
    ("slot", Data),
    ("value", Data),
    ("execution_payment", Data),
    ("blob_kzg_commitments", ProgressiveList(&PUBKEY)),
    ("execution_requests_root", Hash),
]);

static FULU_STATE: Shape = Container(&[
    ("genesis_time", Data),
    ("genesis_validators_root", Hash),
    ("slot", Data),
    ("fork", FORK),
    ("latest_block_header", HEADER),
    ("block_roots", Vector(&HASH, 8192)),
    ("state_roots", Vector(&HASH, 8192)),
    ("historical_roots", List(&HASH, 1 << 24)),
    ("eth1_data", ETH1_DATA),
    ("eth1_data_votes", List(&ETH1_DATA, 2048)),
    ("eth1_deposit_index", Data),
    ("validators", List(&OBJECT, 1 << 40)),
    ("balances", PackedList(1 << 38)),
    ("randao_mixes", Vector(&HASH, 65536)),
    ("slashings", Packed(2048)),
    ("previous_epoch_participation", PackedList(1 << 35)),
    ("current_epoch_participation", PackedList(1 << 35)),
    ("justification_bits", Data),
    ("previous_justified_checkpoint", CHECKPOINT),
    ("current_justified_checkpoint", CHECKPOINT),
    ("finalized_checkpoint", CHECKPOINT),
    ("inactivity_scores", PackedList(1 << 38)),
    ("current_sync_committee", SYNC_COMMITTEE),
    ("next_sync_committee", SYNC_COMMITTEE),
    ("latest_execution_payload_header", Object),
    ("next_withdrawal_index", Data),
    ("next_withdrawal_validator_index", Data),
    ("historical_summaries", List(&HISTORICAL_SUMMARY, 1 << 24)),
    ("deposit_requests_start_index", Data),
    ("deposit_balance_to_consume", Data),
    ("exit_balance_to_consume", Data),
    ("earliest_exit_epoch", Data),
    ("consolidation_balance_to_consume", Data),
    ("earliest_consolidation_epoch", Data),
    ("pending_deposits", List(&OBJECT, 1 << 27)),
    ("pending_partial_withdrawals", List(&OBJECT, 1 << 27)),
    ("pending_consolidations", List(&OBJECT, 1 << 18)),
    ("proposer_lookahead", Packed(16)),
]);

static GLOAS_STATE: Shape = Progressive(&[
    ("genesis_time", Data),
    ("genesis_validators_root", Hash),
    ("slot", Data),
    ("fork", FORK),
    ("latest_block_header", HEADER),
    ("block_roots", Vector(&HASH, 8192)),
    ("state_roots", Vector(&HASH, 8192)),
    ("historical_roots", List(&HASH, 1 << 24)),
    ("eth1_data", ETH1_DATA),
    ("eth1_data_votes", List(&ETH1_DATA, 2048)),
    ("eth1_deposit_index", Data),
    ("validators", ProgressiveList(&OBJECT)),
    ("balances", ProgressivePacked),
    ("randao_mixes", Vector(&HASH, 65536)),
    ("slashings", Packed(2048)),
    ("previous_epoch_participation", ProgressivePacked),
    ("current_epoch_participation", ProgressivePacked),
    ("justification_bits", Data),
    ("previous_justified_checkpoint", CHECKPOINT),
    ("current_justified_checkpoint", CHECKPOINT),
    ("finalized_checkpoint", CHECKPOINT),
    ("inactivity_scores", ProgressivePacked),
    ("current_sync_committee", SYNC_COMMITTEE),
    ("next_sync_committee", SYNC_COMMITTEE),
    ("latest_block_hash", Hash),
    ("next_withdrawal_index", Data),
    ("next_withdrawal_validator_index", Data),
    ("historical_summaries", List(&HISTORICAL_SUMMARY, 1 << 24)),
    ("deposit_requests_start_index", Data),
    ("deposit_balance_to_consume", Data),
    ("exit_balance_to_consume", Data),
    ("earliest_exit_epoch", Data),
    ("consolidation_balance_to_consume", Data),
    ("earliest_consolidation_epoch", Data),
    ("pending_deposits", ProgressiveList(&OBJECT)),
    ("pending_partial_withdrawals", ProgressiveList(&OBJECT)),
    ("pending_consolidations", ProgressiveList(&OBJECT)),
    ("proposer_lookahead", Packed(16)),
    ("builders", ProgressiveList(&OBJECT)),
    ("next_withdrawal_builder_index", Data),
    ("execution_payload_availability", Packed(32)),
    ("builder_pending_payments", Vector(&OBJECT, 64)),
    ("builder_pending_withdrawals", ProgressiveList(&OBJECT)),
    ("latest_execution_payload_bid", Object),
    ("payload_expected_withdrawals", ProgressiveList(&OBJECT)),
    ("ptc_window", Object),
]);

static FULU_BODY: Shape = Container(&[
    ("randao_reveal", SIGNATURE),
    ("eth1_data", ETH1_DATA),
    ("graffiti", Chosen),
    ("proposer_slashings", List(&OBJECT, 16)),
    ("attester_slashings", List(&OBJECT, 1)),
    ("attestations", List(&OBJECT, 8)),
    ("deposits", List(&DEPOSIT, 16)),
    ("voluntary_exits", List(&OBJECT, 16)),
    ("sync_aggregate", SYNC_AGGREGATE),
    ("execution_payload", EXECUTION_PAYLOAD),
    ("bls_to_execution_changes", List(&OBJECT, 16)),
    ("blob_kzg_commitments", List(&PUBKEY, 4096)),
    ("execution_requests", Object),
]);

static GLOAS_BODY: Shape = Progressive(&[
    ("randao_reveal", SIGNATURE),
    ("eth1_data", ETH1_DATA),
    ("graffiti", Chosen),
    ("proposer_slashings", ProgressiveList(&OBJECT)),
    ("attester_slashings", ProgressiveList(&OBJECT)),
    ("attestations", ProgressiveList(&OBJECT)),
    ("deposits", ProgressiveList(&DEPOSIT)),
    ("voluntary_exits", ProgressiveList(&OBJECT)),
    ("sync_aggregate", SYNC_AGGREGATE),
    ("bls_to_execution_changes", ProgressiveList(&OBJECT)),
    (
        "signed_execution_payload_bid",
        Container(&[("message", BID), ("signature", SIGNATURE)]),
    ),
    ("payload_attestations", ProgressiveList(&OBJECT)),
    ("parent_execution_requests", Object),
]);

/// The indices of `Config::forks` in `packages/kit/src/networks.ts`.
const FULU: [u64; 4] = [169, 86, 87, 812];
const GLOAS: [u64; 4] = [735, 2945, 2946, 2856];

#[test]
fn every_index_names_its_field_in_its_own_fork() {
    for (state, body, [finalized, current, next, block_hash]) in [
        (FULU_STATE, FULU_BODY, FULU),
        (GLOAS_STATE, GLOAS_BODY, GLOAS),
    ] {
        assert_eq!(land(state, finalized), on("finalized_checkpoint.root"));
        assert_eq!(land(state, current), on("current_sync_committee"));
        assert_eq!(land(state, next), on("next_sync_committee"));
        let expected = if block_hash == 812 {
            "execution_payload.block_hash"
        } else {
            "signed_execution_payload_bid.message.parent_block_hash"
        };
        assert_eq!(land(body, block_hash), on(expected));
    }
}

#[test]
fn gloas_indices_in_a_fulu_state_go_below_data() {
    assert_eq!(
        land(FULU_STATE, 735),
        Landing::Below("historical_summaries.length".into(), 2)
    );
    assert_eq!(
        land(FULU_STATE, 2945),
        Landing::Below("deposit_requests_start_index".into(), 5)
    );
    assert_eq!(
        land(FULU_STATE, 2946),
        Landing::Below("deposit_requests_start_index".into(), 5)
    );
}

#[test]
fn fulu_indices_in_a_gloas_state_land_where_no_proof_can() {
    // A version chunk, `07000000` and zeros on mainnet, is no SHA-256 output.
    assert_eq!(land(GLOAS_STATE, 169), on("fork.current_version"));
    // `hash(hash(body_root, 0), hash(0, 0))`: its right half would be the aggregate key's root,
    // so the key would be 48 zero bytes, which no compressed key is.
    assert_eq!(land(GLOAS_STATE, 87), on("latest_block_header.(1, 1)"));
    // Only the checkpoint reads the current committee, and the deployer vouches for it.
    assert_eq!(land(GLOAS_STATE, 86), on("latest_block_header.(1, 0)"));
}

#[test]
fn block_hash_indices_of_the_other_fork_never_reach_chosen_bytes() {
    // `deposits` is empty since EIP-6110 finished, so this node is a zero subtree; and with
    // deposits it would be a SHA-256 node of a deposit proof.
    assert_eq!(land(FULU_BODY, 2856), on("deposits[10].proof.(1, 0)"));
    assert_eq!(
        land(GLOAS_BODY, 812),
        Landing::Below("active_fields".into(), 8)
    );
}
