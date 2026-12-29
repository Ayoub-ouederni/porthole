/** The SSZ roots and branches the kit builds itself. */
import { sha256 } from "@noble/hashes/sha2.js";
import { concat, equal, littleEndian } from "../bytes.ts";
import type { BeaconHeader } from "../types.ts";

export const ZERO = new Uint8Array(32);

export const hashPair = (left: Uint8Array, right: Uint8Array): Uint8Array => sha256(concat([left, right]));

export const depth = (gindex: number): number => 31 - Math.clz32(gindex);

export const uint64 = (value: bigint): Uint8Array => chunk(littleEndian(value, 8));

/** `bytes`, at most 32, padded to a chunk. */
export function chunk(bytes: Uint8Array): Uint8Array {
  if (bytes.length > 32) throw new Error("more than a chunk");
  const out = new Uint8Array(32);
  out.set(bytes);
  return out;
}

/** A binary Merkle tree over `leaves`, padded with zero chunks to `width` leaves. */
export class Tree {
  readonly levels: Uint8Array[][];

  constructor(leaves: Uint8Array[], width = leaves.length) {
    if (width & (width - 1) || leaves.length > width) throw new Error("width must be a power of two");
    let level = [...leaves, ...Array.from({ length: width - leaves.length }, () => ZERO)];
    this.levels = [level];
    while (level.length > 1) {
      const next: Uint8Array[] = [];
      for (let index = 0; index < level.length; index += 2) next.push(hashPair(level[index]!, level[index + 1]!));
      this.levels.push(next);
      level = next;
    }
  }

  get root(): Uint8Array {
    return this.levels.at(-1)![0]!;
  }

  /** Sibling hashes of leaf `index`, deepest first. */
  branch(index: number): Uint8Array[] {
    return this.levels.slice(0, -1).map((level, height) => level[(index >> height) ^ 1]!);
  }
}

export function headerRoot(header: BeaconHeader): Uint8Array {
  return new Tree([
    uint64(header.slot),
    uint64(header.proposerIndex),
    header.parentRoot,
    header.stateRoot,
    header.bodyRoot,
  ], 8).root;
}

/** Root of a fixed byte string of more than one chunk, such as a compressed BLS key. */
export function bytesRoot(bytes: Uint8Array): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.length; offset += 32) chunks.push(chunk(bytes.slice(offset, offset + 32)));
  return new Tree(chunks, 1 << Math.ceil(Math.log2(chunks.length))).root;
}

/** Walks `branch` from `leaf` at `gindex`, as the contract does. */
export function branchRoot(leaf: Uint8Array, branch: Uint8Array[], gindex: number): Uint8Array {
  return branch.reduce(
    (node, sibling, level) => ((gindex >> level) & 1 ? hashPair(sibling, node) : hashPair(node, sibling)),
    leaf,
  );
}

/**
 * A branch as the beacon API serves it, cut to the depth of `gindex`. Data of an older fork
 * served in a newer fork's format is padded at the front with zero hashes (`normalize_merkle_branch`).
 */
export function exactBranch(branch: Uint8Array[], gindex: number): Uint8Array {
  const extra = branch.length - depth(gindex);
  if (extra < 0 || branch.slice(0, extra).some((hash) => !equal(hash, ZERO))) {
    throw new Error(`a branch of ${branch.length} does not fit index ${gindex}`);
  }
  return concat(branch.slice(extra));
}

/** Fields of a Deneb `ExecutionPayloadHeader`, as the beacon API names them. */
export interface PayloadHeader {
  parent_hash: Uint8Array;
  fee_recipient: Uint8Array;
  state_root: Uint8Array;
  receipts_root: Uint8Array;
  logs_bloom: Uint8Array;
  prev_randao: Uint8Array;
  block_number: bigint;
  gas_limit: bigint;
  gas_used: bigint;
  timestamp: bigint;
  extra_data: Uint8Array;
  base_fee_per_gas: bigint;
  block_hash: Uint8Array;
  transactions_root: Uint8Array;
  withdrawals_root: Uint8Array;
  blob_gas_used: bigint;
  excess_blob_gas: bigint;
}

/** Position of `block_hash` among the 17 fields. */
const BLOCK_HASH_FIELD = 12;

/** Sibling hashes of `block_hash` within the payload header, deepest first. */
export function payloadBlockHashBranch(payload: PayloadHeader): Uint8Array[] {
  const fields = [
    payload.parent_hash,
    chunk(payload.fee_recipient),
    payload.state_root,
    payload.receipts_root,
    bytesRoot(payload.logs_bloom),
    payload.prev_randao,
    uint64(payload.block_number),
    uint64(payload.gas_limit),
    uint64(payload.gas_used),
    uint64(payload.timestamp),
    hashPair(chunk(payload.extra_data), littleEndian(BigInt(payload.extra_data.length), 32)),
    littleEndian(payload.base_fee_per_gas, 32),
    payload.block_hash,
    payload.transactions_root,
    payload.withdrawals_root,
    uint64(payload.blob_gas_used),
    uint64(payload.excess_blob_gas),
  ];
  return new Tree(fields, 32).branch(BLOCK_HASH_FIELD);
}
