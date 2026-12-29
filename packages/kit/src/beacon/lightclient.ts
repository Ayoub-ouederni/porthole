/**
 * Light client data from the beacon API (`/eth/v1/beacon/light_client/*`), turned into the
 * `Update` and `Checkpoint` the contract takes.
 */
import { concat, fixedHex, fromHex } from "../bytes.ts";
import { forkAt, periodAt, type Network } from "../networks.ts";
import type { AbsentKey, BeaconHeader, Checkpoint, Committee, CommitteeProof, ExecutionProof, Update } from "../types.ts";
import { uncompressKey, uncompressSignature } from "./bls.ts";
import { executionBlock } from "./execution.ts";
import { beaconGet } from "./http.ts";
import { bytesRoot, exactBranch, headerRoot, payloadBlockHashBranch, Tree, type PayloadHeader } from "./ssz.ts";

export interface ApiBeaconHeader {
  slot: string;
  proposer_index: string;
  parent_root: string;
  state_root: string;
  body_root: string;
}

/** Deneb to Fulu carry the payload header, Gloas only the hash of the parent payload. */
export interface ApiHeader {
  beacon: ApiBeaconHeader;
  execution?: Record<keyof PayloadHeader, string>;
  execution_block_hash?: string;
  execution_branch: string[];
}

export interface ApiCommittee {
  pubkeys: string[];
  aggregate_pubkey: string;
}

export interface ApiUpdate {
  attested_header: ApiHeader;
  next_sync_committee?: ApiCommittee;
  next_sync_committee_branch?: string[];
  finalized_header: ApiHeader;
  finality_branch: string[];
  sync_aggregate: { sync_committee_bits: string; sync_committee_signature: string };
  signature_slot: string;
}

export interface ApiBootstrap {
  header: ApiHeader;
  current_sync_committee: ApiCommittee;
  current_sync_committee_branch: string[];
}

const COMMITTEE_SIZE = 512;
/** The beacon API's `MAX_REQUEST_LIGHT_CLIENT_UPDATES`. */
const MAX_UPDATES_PER_REQUEST = 128n;

export function beaconHeader(header: ApiBeaconHeader): BeaconHeader {
  return {
    slot: BigInt(header.slot),
    proposerIndex: BigInt(header.proposer_index),
    parentRoot: fixedHex(header.parent_root, 32),
    stateRoot: fixedHex(header.state_root, 32),
    bodyRoot: fixedHex(header.body_root, 32),
  };
}

const hashes = (branch: string[]): Uint8Array[] => branch.map((hash) => fixedHex(hash, 32));

/** The 512 keys of a committee, kept to prove the keys of absent members. */
export class CommitteeKeys {
  readonly keys: Uint8Array[];
  readonly tree: Tree;
  readonly committee: Committee;

  constructor(api: ApiCommittee) {
    if (api.pubkeys.length !== COMMITTEE_SIZE) throw new Error(`a committee of ${api.pubkeys.length} keys`);
    this.keys = api.pubkeys.map((key) => fixedHex(key, 48));
    this.tree = new Tree(this.keys.map(bytesRoot));
    this.committee = { keysRoot: this.tree.root, aggregate: uncompressKey(fixedHex(api.aggregate_pubkey, 48)) };
  }

  /** The members whose bit is not set, in committee order. */
  absent(participation: Uint8Array): AbsentKey[] {
    const absent: AbsentKey[] = [];
    for (let index = 0; index < COMMITTEE_SIZE; index++) {
      if ((participation[index >> 3]! >> (index & 7)) & 1) continue;
      absent.push({ key: uncompressKey(this.keys[index]!), branch: concat(this.tree.branch(index)) });
    }
    return absent;
  }
}

/** The execution block named by `header`, with its proof against `body_root`. */
async function executionProof(network: Network, header: ApiHeader): Promise<ExecutionProof> {
  const fork = forkAt(network, BigInt(header.beacon.slot));
  const gindex = network.forks[fork]!.layout.blockHash;
  const payload = header.execution;
  const hash = fromHex(header.execution_block_hash ?? payload?.block_hash ?? "");
  // A Deneb-style header proves the whole payload header; the block hash is one of its fields.
  const branch = payload
    ? [...payloadBlockHashBranch(payloadHeader(payload)), ...hashes(header.execution_branch)]
    : hashes(header.execution_branch);
  const { header: rlp } = await executionBlock(network, hash);
  return { header: rlp, branch: exactBranch(branch, gindex), fork };
}

function payloadHeader(api: Record<keyof PayloadHeader, string>): PayloadHeader {
  const integer = (key: keyof PayloadHeader) => BigInt(api[key]);
  return {
    parent_hash: fixedHex(api.parent_hash, 32),
    fee_recipient: fixedHex(api.fee_recipient, 20),
    state_root: fixedHex(api.state_root, 32),
    receipts_root: fixedHex(api.receipts_root, 32),
    logs_bloom: fixedHex(api.logs_bloom, 256),
    prev_randao: fixedHex(api.prev_randao, 32),
    block_number: integer("block_number"),
    gas_limit: integer("gas_limit"),
    gas_used: integer("gas_used"),
    timestamp: integer("timestamp"),
    extra_data: fromHex(api.extra_data),
    base_fee_per_gas: integer("base_fee_per_gas"),
    block_hash: fixedHex(api.block_hash, 32),
    transactions_root: fixedHex(api.transactions_root, 32),
    withdrawals_root: fixedHex(api.withdrawals_root, 32),
    blob_gas_used: integer("blob_gas_used"),
    excess_blob_gas: integer("excess_blob_gas"),
  };
}

export async function toCheckpoint(network: Network, bootstrap: ApiBootstrap): Promise<Checkpoint> {
  const execution = await executionProof(network, bootstrap.header);
  const keys = new CommitteeKeys(bootstrap.current_sync_committee);
  const gindex = network.forks[execution.fork]!.layout.currentCommittee;
  return {
    header: beaconHeader(bootstrap.header.beacon),
    execution,
    committee: { committee: keys.committee, branch: exactBranch(hashes(bootstrap.current_sync_committee_branch), gindex) },
  };
}

/**
 * `api` as an `Update` signed by `signers`. `withCommittee` keeps the next committee, which the
 * contract only takes from an update whose attested and finalized headers share a period.
 */
export async function toUpdate(network: Network, api: ApiUpdate, signers: CommitteeKeys, withCommittee: boolean): Promise<Update> {
  const attested = beaconHeader(api.attested_header.beacon);
  const attestedFork = forkAt(network, attested.slot);
  const signatureSlot = BigInt(api.signature_slot);
  const participation = fixedHex(api.sync_aggregate.sync_committee_bits, 64);
  const layout = network.forks[attestedFork]!.layout;
  let nextCommittee: CommitteeProof | null = null;
  if (withCommittee) {
    if (!api.next_sync_committee || !api.next_sync_committee_branch) throw new Error("the update has no next committee");
    nextCommittee = {
      committee: new CommitteeKeys(api.next_sync_committee).committee,
      branch: exactBranch(hashes(api.next_sync_committee_branch), layout.nextCommittee),
    };
  }
  return {
    attested,
    attestedFork,
    finalized: beaconHeader(api.finalized_header.beacon),
    finalityBranch: exactBranch(hashes(api.finality_branch), layout.finalizedRoot),
    execution: await executionProof(network, api.finalized_header),
    participation,
    absent: signers.absent(participation),
    signature: uncompressSignature(fixedHex(api.sync_aggregate.sync_committee_signature, 96)),
    signatureSlot,
    signatureFork: forkAt(network, signatureSlot > 0n ? signatureSlot - 1n : 0n),
    nextCommittee,
  };
}

export async function finalityUpdate(network: Network): Promise<ApiUpdate> {
  const answer = await beaconGet<{ data: ApiUpdate }>(network.beaconApis, "/eth/v1/beacon/light_client/finality_update");
  return answer.data;
}

/** The best update of each period from `first` to `last`, as the beacon API keeps them. */
export async function periodUpdates(network: Network, first: bigint, last: bigint): Promise<Map<bigint, ApiUpdate>> {
  const updates = new Map<bigint, ApiUpdate>();
  for (let start = first; start <= last; start += MAX_UPDATES_PER_REQUEST) {
    const count = last - start + 1n < MAX_UPDATES_PER_REQUEST ? last - start + 1n : MAX_UPDATES_PER_REQUEST;
    const path = `/eth/v1/beacon/light_client/updates?start_period=${start}&count=${count}`;
    const answer = await beaconGet<{ data: ApiUpdate }[]>(network.beaconApis, path, (answer) => {
      if (!Array.isArray(answer) || answer.length !== Number(count)) throw new Error(`expected ${count} updates`);
    });
    answer.forEach(({ data }, index) => updates.set(start + BigInt(index), data));
  }
  return updates;
}

export async function bootstrap(network: Network, blockRoot: Uint8Array): Promise<ApiBootstrap> {
  let hex = "0x";
  for (const byte of blockRoot) hex += byte.toString(16).padStart(2, "0");
  const answer = await beaconGet<{ data: ApiBootstrap }>(network.beaconApis, `/eth/v1/beacon/light_client/bootstrap/${hex}`);
  return answer.data;
}

/** Whether `api` can bring the committee of the next period: everything in one period. */
export function bringsCommittee(api: ApiUpdate, period: bigint): boolean {
  return (
    api.next_sync_committee !== undefined &&
    periodAt(BigInt(api.attested_header.beacon.slot)) === period &&
    periodAt(BigInt(api.finalized_header.beacon.slot)) === period &&
    periodAt(BigInt(api.signature_slot)) === period
  );
}

export const blockRoot = (api: ApiBeaconHeader): Uint8Array => headerRoot(beaconHeader(api));
