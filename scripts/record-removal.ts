/**
 * Waits until some Safe on Ethereum removes an owner and records what Porthole says about that
 * owner's old signature before and after. Nothing is staged: these are other people's Safes.
 *
 *     npm run record:removal
 *
 * An old transaction of the Safe, which the owner had signed, is checked again with the Safe's own
 * `checkSignatures`: first on the last final state in which the owner still belongs to the Safe,
 * then on the first final state in which they do not. Both answers are transactions on Stellar.
 */
import { writeFile } from "node:fs/promises";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { encodeCall, parseFunction, revertReason } from "../packages/kit/src/abi.ts";
import { firstAnswer, rpcCall } from "../packages/kit/src/beacon/http.ts";
import { fromHex, toHex } from "../packages/kit/src/bytes.ts";
import { toJson } from "../packages/kit/src/json.ts";
import { mainnet } from "../packages/kit/src/networks.ts";
import { DEFAULT_GAS, Porthole, stateBlock } from "../packages/kit/src/porthole.ts";
import { INVALID_OWNER, REMOVAL_MAX_AGE, type Removal, type Witness } from "../packages/kit/src/removal.ts";
import * as codec from "../packages/kit/src/scval.ts";
import { LiveEthereum } from "../packages/kit/src/source.ts";
import { serverAnswer } from "../packages/kit/src/state.ts";
import type { Answer, Call } from "../packages/kit/src/types.ts";
import { newStellar, pause, readDeployments, root } from "./common.ts";
import { takeSnapshot } from "./snapshot.ts";

const REMOVED_OWNER = toHex(keccak_256(new TextEncoder().encode("RemovedOwner(address)")));
const POLL_MS = 60_000;
/** Public servers keep the state of the last 128 blocks. */
const FRESH_BLOCKS = 40;
const deployments = await readDeployments();
const stellar = newStellar();
const porthole = new Porthole(stellar, new LiveEthereum(mainnet), deployments.chains.mainnet);

interface Event {
  safe: string;
  owner: string;
  block: bigint;
  transaction: string;
}

interface Candidate {
  /** The old transaction on Ethereum. */
  safeTxHash: string;
  executed: string | null;
  call: Call;
}

async function removalsSince(block: bigint, head: bigint): Promise<Event[]> {
  const range = { fromBlock: `0x${block.toString(16)}`, toBlock: `0x${head.toString(16)}`, topics: [REMOVED_OWNER] };
  const logs = await rpcCall<{ address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string }[]>(
    mainnet.executionRpcs,
    "eth_getLogs",
    [range],
  );
  return logs.map(({ address, topics, data, blockNumber, transactionHash }) => ({
    safe: address.toLowerCase(),
    owner: `0x${(topics[1] ?? data).slice(-40).toLowerCase()}`,
    block: BigInt(blockNumber),
    transaction: transactionHash,
  }));
}

function checksum(address: string): string {
  const digits = address.slice(2).toLowerCase();
  const hash = toHex(keccak_256(new TextEncoder().encode(digits))).slice(2);
  return `0x${[...digits].map((digit, index) => (parseInt(hash[index]!, 16) >= 8 ? digit.toUpperCase() : digit)).join("")}`;
}

/**
 * Old transactions of the Safe with a signature of the owner. Often another owner approved by
 * sending the transaction, which the Safe only accepts from that owner, so the question then
 * comes from there.
 */
async function candidates({ safe, owner, transaction }: Event): Promise<Candidate[]> {
  const url = `https://api.safe.global/tx-service/eth/api/v1/safes/${checksum(safe)}/multisig-transactions/?executed=true&limit=20`;
  const page = await firstAnswer([url], async (url) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`answered ${response.status}`);
    return (await response.json()) as {
      results: {
        safeTxHash: string;
        transactionHash: string | null;
        signatures: string | null;
        confirmations: { owner: string; signatureType: string }[] | null;
      }[];
    };
  });
  const check = parseFunction("checkSignatures(bytes32,bytes,bytes)");
  const found: Candidate[] = [];
  for (const { safeTxHash, transactionHash, signatures, confirmations } of page.results) {
    if (!signatures) continue;
    if (!confirmations?.some((one) => one.owner.toLowerCase() === owner && /EOA|ETH_SIGN/.test(one.signatureType))) continue;
    const sender = confirmations.find((one) => one.signatureType === "APPROVED_HASH");
    const data = encodeCall(check, [fromHex(safeTxHash), new Uint8Array(), fromHex(signatures)]);
    const from = sender ? fromHex(sender.owner.toLowerCase()) : new Uint8Array(20);
    found.push({ safeTxHash, executed: transactionHash, call: { from, to: fromHex(safe), data, gas: DEFAULT_GAS } });
  }
  // Last the removal itself, which the owner may have signed too.
  return found.sort((a, b) => Number(a.executed === transaction) - Number(b.executed === transaction));
}

/** Asks on Stellar and records the answer there. */
async function witness(call: Call): Promise<Witness> {
  const reply = await porthole.ask(call, REMOVAL_MAX_AGE);
  if (!reply.answer) throw new Error(`Porthole refused: ${reply.run.failure?.detail}`);
  const snapshot = await takeSnapshot(stellar, [reply.run]);
  const receipt = await porthole.record(call, reply.evidence, REMOVAL_MAX_AGE);
  if (!receipt.value) throw new Error(`the transaction failed: ${receipt.failure?.detail}`);
  return {
    answer: codec.answer.decode(receipt.value),
    signers: reply.signers,
    transaction: receipt.transaction!,
    evidence: reply.evidence,
    snapshot,
  };
}

/** Not any refusal will do: a removal may also change how many signatures the Safe wants. */
const refusesOwner = ({ outcome, data }: Pick<Answer, "outcome" | "data">) =>
  outcome === "Reverted" && revertReason(data) === INVALID_OWNER;

async function finalBlock(): Promise<bigint> {
  const updates = await porthole.source.updates(await porthole.clientState());
  const newest = updates.at(-1);
  return newest ? stateBlock(newest.execution.header).number : (await porthole.latest()).number;
}

async function follow(event: Event, { safeTxHash, executed, call }: Candidate): Promise<boolean> {
  const before = await witness(call);
  if (before.answer.outcome !== "Returned" || before.answer.block >= event.block) return false;
  console.log(`before: accepted at block ${before.answer.block}, ${deployments.explorer}/tx/${before.transaction}`);
  while ((await finalBlock()) < event.block) await pause(POLL_MS);
  const after = await witness(call);
  console.log(`after: ${after.answer.outcome} at block ${after.answer.block}, ${deployments.explorer}/tx/${after.transaction}`);
  if (!refusesOwner(after.answer)) return false;
  const recording: Removal = { ...event, safeTxHash, executed, call, addresses: porthole.addresses, before, after };
  await writeFile(new URL("recordings/removal.json", root), JSON.stringify(toJson(recording)));
  return true;
}

const quantity = async () => BigInt(await rpcCall<string>(mainnet.executionRpcs, "eth_blockNumber", []));
let next = (await quantity()) - BigInt(FRESH_BLOCKS);
for (let done = false; !done; ) {
  const head = await quantity();
  for (const removal of head >= next ? await removalsSince(next, head) : []) {
    console.log(`block ${removal.block}: Safe ${removal.safe} removed ${removal.owner}`);
    try {
      const final = await finalBlock();
      if (final >= removal.block) {
        console.log("  final already");
        continue;
      }
      const old = await candidates(removal);
      console.log(`  ${old.length} old signatures`);
      for (const candidate of old) {
        const [before, now] = await Promise.all([
          serverAnswer(mainnet, candidate.call, final),
          serverAnswer(mainnet, candidate.call, head),
        ]);
        if (before.outcome !== "Returned" || !refusesOwner(now)) continue;
        done = await follow(removal, candidate);
        break;
      }
    } catch (error) {
      console.log(`  given up: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (done) break;
  }
  next = head + 1n;
  if (!done) await pause(POLL_MS);
}
