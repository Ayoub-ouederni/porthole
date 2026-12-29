/**
 * Goes through the demo on the live networks and records everything it reads, so that the page can
 * show it without a network. `packages/kit/test/demo.test.ts` replays the recording and compares.
 *
 *     npm run record:demo
 */
import { writeFile } from "node:fs/promises";
import { keccak_256 } from "@noble/hashes/sha3.js";
import type { xdr } from "@stellar/stellar-sdk";
import { toHex } from "../packages/kit/src/bytes.ts";
import { Demo, questionCall, type DemoRecording } from "../packages/kit/src/demo.ts";
import { toJson } from "../packages/kit/src/json.ts";
import { networks } from "../packages/kit/src/networks.ts";
import { complete, stateBlock } from "../packages/kit/src/porthole.ts";
import { demoSafe, payees, questions } from "../packages/kit/src/questions.ts";
import { ProofBuilder } from "../packages/kit/src/state.ts";
import type { RecordedCall } from "../packages/kit/src/source.ts";
import type { Invocation, LiveStellar, Run } from "../packages/kit/src/stellar.ts";
import { newStellar, pause, readDeployments, root, transactionLink, XLM } from "./common.ts";
import { takeSnapshot } from "./snapshot.ts";

const deployments = await readDeployments();
const stellar = newStellar();
const runs: Run[] = [];
const asked: xdr.LedgerKey[] = [];

/** Passes everything on and remembers what was read. */
const watched = new Proxy(stellar, {
  get(target: LiveStellar, name) {
    if (name === "simulate") {
      return async (invocation: Invocation, auth?: xdr.SorobanAuthorizationEntry[]) => {
        const run = await target.simulate(invocation, auth);
        runs.push(run);
        return run;
      };
    }
    if (name === "entries") {
      return (keys: xdr.LedgerKey[]) => {
        asked.push(...keys);
        return target.entries(keys);
      };
    }
    const value: unknown = Reflect.get(target, name, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
const demo = Demo.on(watched, deployments);

/** Every way in which none, some or all of these people can sign. */
function subsets<T>(items: T[]): T[][] {
  return items.reduce<T[][]>((all, item) => [...all, ...all.map((some) => [...some, item])], [[]]);
}

/** The Safe looks at as many signatures as it needs. Mallory's comes last and is then ignored. */
const isEnough = (signers: string[]) => signers.filter((key) => key !== demoSafe.stranger.privateKey).length >= 2;
const keys = [...demoSafe.owners, demoSafe.stranger].map((person) => person.privateKey);

async function recordQuestions(): Promise<DemoRecording["ethereum"]["mainnet"]> {
  const porthole = demo.portholes.mainnet;
  const calls: RecordedCall[] = [];
  let updates;
  let block;
  for (const question of questions) {
    // Once as usual, relying on what the contract has saved, and once with everything.
    await demo.ask(question);
    const { call } = questionCall(question);
    const { evidence, growing } = await porthole.gather(call, { whole: true });
    const run = await complete(evidence, growing, () => porthole.askWith(call, evidence));
    if (run.failure) throw new Error(`${question.id}: ${run.failure.detail}`);
    if (block !== undefined && block !== evidence.block) throw new Error("Ethereum moved on. Start again.");
    ({ updates, block } = evidence);
    const answer = await porthole.source.serverAnswer(call, block);
    calls.push({ to: call.to, data: call.data, proof: evidence.proof, answer });
  }
  return { updates: updates!, calls };
}

/** Storage slots whose paths start with every possible byte. The trie of a small Safe ends there. */
function slotsEverywhere(): string[] {
  const found = new Map<number, string>();
  for (let slot = keccak_256(new Uint8Array()); found.size < 256; slot = keccak_256(slot)) {
    found.set(keccak_256(slot)[0]!, toHex(slot));
  }
  return [...found.values()];
}

async function recordSafe(): Promise<DemoRecording["ethereum"]["sepolia"]> {
  const { accounts, safe } = demo;
  const porthole = demo.portholes.sepolia;
  const proposal = await demo.propose(payees[0]!.address, 25n * XLM);
  for (const { address } of payees.slice(1)) await demo.propose(address, 25n * XLM);
  const call = accounts.question(proposal, []);
  const { evidence } = await porthole.gather(call, { whole: true });
  const block = stateBlock(evidence.updates.at(-1)!.execution.header);
  const builder = new ProofBuilder(networks.sepolia, block, async () => []);
  for (const signers of subsets(keys)) {
    const signatures = signers.map((key) => demo.sign(proposal, key));
    await builder.addCall(accounts.question(proposal, signatures));
    const { run } = await accounts.approve(proposal, signatures);
    if (isEnough(signers) === (run.failure !== null)) throw new Error(`${signers.length} signers: ${run.failure?.detail}`);
    await accounts.approveWith(proposal, signatures, { ...evidence, proof: builder.proof() }, builder);
  }
  // Signatures for something else seem to come from anybody. These prove that nobody is an owner.
  await builder.addAccount(toHex(safe), slotsEverywhere());
  return { updates: evidence.updates, calls: [{ to: safe, data: null, proof: builder.proof(), answer: null }] };
}

// With news for both light clients, the recording shows how an update and a call go together.
for (const porthole of Object.values(demo.portholes)) {
  while ((await porthole.source.updates(await porthole.clientState())).length === 0) await pause(20_000);
}
const [mainnet, sepolia] = await Promise.all([recordQuestions(), recordSafe()]);
const recording: DemoRecording = {
  recordedAt: new Date().toISOString(),
  deployments,
  snapshot: await takeSnapshot(stellar, runs, asked),
  ethereum: { mainnet, sepolia },
};

// The same payment for real, so that the page can link to one even without a network.
const proposal = await demo.propose(payees[0]!.address, 25n * XLM);
const { entry } = await demo.accounts.approve(proposal, keys.slice(0, 2).map((key) => demo.sign(proposal, key)));
const receipt = await demo.accounts.send(proposal, entry);
if (receipt.failure) throw new Error(`the real payment failed: ${receipt.failure.detail}`);
console.log(`paid for real: ${transactionLink(receipt)}`);
recording.payment = {
  transaction: receipt.transaction!,
  fee: String(receipt.fee),
  instructions: receipt.instructions,
};
await writeFile(new URL("recordings/demo.json", root), JSON.stringify(toJson(recording)));
console.log(`recorded with ${recording.snapshot.entries.length} entries of Stellar's ledger`);
