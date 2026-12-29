/**
 * Records real light client data of Ethereum mainnet and Sepolia into `vectors/beacon/`, so
 * that the contract tests replay what the networks really produced.
 *
 *   node scripts/record-beacon.ts [mainnet|sepolia]
 *
 * For a current period C it keeps a checkpoint in period C - 2, the best update of periods
 * C - 2, C - 1 and C (each brings the next committee), the newest finality update, and every
 * execution block they name as a public node returns it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  blockRoot,
  bootstrap,
  CommitteeKeys,
  executionBlock,
  finalityUpdate,
  periodUpdates,
  toCheckpoint,
  toUpdate,
  type RpcBlock,
} from "../packages/kit/src/beacon/index.ts";
import { toJson } from "../packages/kit/src/json.ts";
import { contractConfig, networks, periodAt, type Network } from "../packages/kit/src/networks.ts";
import type { Update } from "../packages/kit/src/types.ts";

/** What a block's header holds, which is all the tests compare. */
const HEADER_FIELDS = [
  "hash", "parentHash", "sha3Uncles", "miner", "stateRoot", "transactionsRoot", "receiptsRoot", "logsBloom",
  "difficulty", "number", "gasLimit", "gasUsed", "timestamp", "extraData", "mixHash", "nonce", "baseFeePerGas",
  "withdrawalsRoot", "blobGasUsed", "excessBlobGas", "parentBeaconBlockRoot", "requestsHash",
  "blockAccessListHash", "slotNumber",
] as const satisfies readonly (keyof RpcBlock)[];

async function record(network: Network) {
  const finality = await finalityUpdate(network);
  const now = periodAt(BigInt(finality.signature_slot));
  const updates = await periodUpdates(network, now - 2n, now);
  const first = updates.get(now - 2n)!;
  const start = await bootstrap(network, blockRoot(first.finalized_header.beacon));
  const checkpoint = await toCheckpoint(network, start);

  const committees = new Map<bigint, CommitteeKeys>([[now - 2n, new CommitteeKeys(start.current_sync_committee)]]);
  for (const [period, update] of updates) committees.set(period + 1n, new CommitteeKeys(update.next_sync_committee!));
  const periods: Update[] = [];
  for (const [period, update] of updates) periods.push(await toUpdate(network, update, committees.get(period)!, true));
  const newest = await toUpdate(network, finality, committees.get(now)!, false);

  const blocks = [];
  for (const proof of [checkpoint.execution, ...periods.map((update) => update.execution), newest.execution]) {
    const { block } = await executionBlock(network, keccak_256(proof.header));
    blocks.push(Object.fromEntries(HEADER_FIELDS.filter((field) => field in block).map((field) => [field, block[field]])));
  }
  return {
    network: network.name,
    recordedAt: BigInt(Math.floor(Date.now() / 1000)),
    config: contractConfig(network),
    checkpoint,
    periodUpdates: periods,
    finalityUpdate: newest,
    blocks,
  };
}

const chosen = process.argv[2] ? [process.argv[2] as keyof typeof networks] : (["mainnet", "sepolia"] as const);
mkdirSync(new URL("../vectors/beacon/", import.meta.url), { recursive: true });
for (const name of chosen) {
  const recording = await record(networks[name]);
  const path = new URL(`../vectors/beacon/${name}.json`, import.meta.url);
  writeFileSync(path, JSON.stringify(toJson(recording), null, 1) + "\n");
  const signers = (update: Update) => update.participation.reduce((sum, byte) => sum + popcount(byte), 0);
  console.log(
    `${name}: checkpoint slot ${recording.checkpoint.header.slot}, ` +
      `${recording.periodUpdates.length} period updates (${recording.periodUpdates.map(signers).join(", ")} signers), ` +
      `finality at slot ${recording.finalityUpdate.finalized.slot} (${signers(recording.finalityUpdate)} signers)`,
  );
}

function popcount(byte: number): number {
  let count = 0;
  for (let rest = byte; rest; rest >>= 1) count += rest & 1;
  return count;
}
