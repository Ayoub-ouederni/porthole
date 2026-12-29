/**
 * Execution block headers fetched by hash and encoded in RLP here, so that the contract can
 * check them against the hash the beacon chain proves.
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import { concat, equal, fromHex, minimalBytes, toHex } from "../bytes.ts";
import type { Network } from "../networks.ts";
import { rpcCall } from "./http.ts";

/** A block as `eth_getBlockByHash` returns it, without transactions. */
export interface RpcBlock {
  hash: string;
  parentHash: string;
  sha3Uncles: string;
  miner: string;
  stateRoot: string;
  transactionsRoot: string;
  receiptsRoot: string;
  logsBloom: string;
  difficulty: string;
  number: string;
  gasLimit: string;
  gasUsed: string;
  timestamp: string;
  extraData: string;
  mixHash: string;
  nonce: string;
  baseFeePerGas: string;
  withdrawalsRoot: string;
  blobGasUsed: string;
  excessBlobGas: string;
  parentBeaconBlockRoot: string;
  requestsHash: string;
  /** Amsterdam, EIP-7928. */
  blockAccessListHash?: string;
  /** Amsterdam, EIP-7843. */
  slotNumber?: string;
}

type Rlp = Uint8Array | Rlp[];

export function rlp(item: Rlp): Uint8Array {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && item[0]! < 0x80) return item;
    return concat([lengthPrefix(0x80, item.length), item]);
  }
  const content = concat(item.map(rlp));
  return concat([lengthPrefix(0xc0, content.length), content]);
}

function lengthPrefix(offset: number, length: number): Uint8Array {
  if (length < 56) return Uint8Array.of(offset + length);
  const digits = minimalBytes(BigInt(length));
  return concat([Uint8Array.of(offset + 55 + digits.length), digits]);
}

const quantity = (hex: string): Uint8Array => minimalBytes(BigInt(hex));

/** The header's fields in their RLP order: 21 up to Osaka, 23 from Amsterdam. */
export function headerRlp(block: RpcBlock): Uint8Array {
  const fields: Rlp[] = [
    fromHex(block.parentHash),
    fromHex(block.sha3Uncles),
    fromHex(block.miner),
    fromHex(block.stateRoot),
    fromHex(block.transactionsRoot),
    fromHex(block.receiptsRoot),
    fromHex(block.logsBloom),
    quantity(block.difficulty),
    quantity(block.number),
    quantity(block.gasLimit),
    quantity(block.gasUsed),
    quantity(block.timestamp),
    fromHex(block.extraData),
    fromHex(block.mixHash),
    fromHex(block.nonce),
    quantity(block.baseFeePerGas),
    fromHex(block.withdrawalsRoot),
    quantity(block.blobGasUsed),
    quantity(block.excessBlobGas),
    fromHex(block.parentBeaconBlockRoot),
    fromHex(block.requestsHash),
  ];
  if (block.blockAccessListHash !== undefined || block.slotNumber !== undefined) {
    if (block.blockAccessListHash === undefined || block.slotNumber === undefined) {
      throw new Error(`block ${block.hash} has only one of the two Amsterdam fields`);
    }
    fields.push(fromHex(block.blockAccessListHash), quantity(block.slotNumber));
  }
  return rlp(fields);
}

/** The block with `hash`, from the first node whose header hashes to it. */
export async function executionBlock(network: Network, hash: Uint8Array): Promise<{ block: RpcBlock; header: Uint8Array }> {
  let header: Uint8Array = new Uint8Array();
  const block = await rpcCall<RpcBlock>(network.executionRpcs, "eth_getBlockByHash", [toHex(hash), false], (block) => {
    header = headerRlp(block);
    if (!equal(keccak_256(header), hash)) throw new Error(`the header of ${toHex(hash)} does not hash to it`);
  });
  return { block, header };
}
