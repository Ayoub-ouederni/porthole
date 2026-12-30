/** Answers that are kept in a file, and payments that are passed on as a link. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { xdr } from "@stellar/stellar-sdk";
import { fromHex, toHex } from "../src/bytes.ts";
import { Demo } from "../src/demo.ts";
import { Engine } from "../src/engine.ts";
import type { Json } from "../src/json.ts";
import { readLink, writeLink } from "../src/payment-link.ts";
import { answerText, compareValidators, prove, readProof, recheck, tamper, writeProof, type ProofFile } from "../src/proof-file.ts";
import { demoSafe, payees, questions } from "../src/questions.ts";
import { signWithKey, transfer } from "../src/safe.ts";
import { lies } from "../src/tamper.ts";

const root = new URL("../../../", import.meta.url);
const engine = await Engine.load(await readFile(new URL("wasm/stellar_host.wasm", root)));
const recording = JSON.parse(await readFile(new URL("recordings/demo.json", root), "utf8")) as Json;
const demo = Demo.recorded(engine, recording);
const { deployments } = demo;

// Whatever tries to reach a network now fails.
globalThis.fetch = () => Promise.reject(new Error("a proof should not need a network"));

const files = new Map<string, string>();
for (const { title, network, contract, function: fn, args } of questions) {
  const proven = await prove(demo.portholes[network], engine, deployments, { network, contract, function: fn, args });
  files.set(title, writeProof(proven));

  test(`keeps the proof: ${title}`, async () => {
    const file = readProof(files.get(title)!);
    const again = await recheck(file, engine, deployments);
    assert.deepEqual(again.values, proven.values);
    assert.equal(answerText(again.answer, again.values), answerText(proven.answer, proven.values));
    assert.ok(again.signers > 341);
    assert.equal(await compareValidators(file), "not compared", "without a network nobody can say more");
  });

  test(`refuses every lie: ${title}`, async () => {
    const file = readProof(files.get(title)!);
    for (const lie of lies) {
      const { refusal } = await tamper(file, lie, engine, deployments);
      assert.ok(refusal && lie.refusals.includes(refusal.name), `${lie.title}: ${refusal?.name}`);
    }
  });
}

test("proves as much if Stellar knows the block already", async () => {
  const later = Demo.recorded(engine, recording);
  const [question] = questions;
  const porthole = later.portholes[question!.network];
  assert.ok((await porthole.follow()).length > 0);
  const { network, contract, function: fn, args } = question!;
  const file = readProof(writeProof(await prove(porthole, engine, deployments, { network, contract, function: fn, args })));
  for (const lie of lies) {
    const { refusal } = await tamper(file, lie, engine, deployments);
    assert.ok(refusal && lie.refusals.includes(refusal.name), `${lie.title}: ${refusal?.name}`);
  }
});

/** The first proof after somebody changed it. */
function changed(change: (file: ProofFile) => void): ProofFile {
  const file = readProof([...files.values()][0]!);
  change(file);
  return readProof(writeProof(file));
}

const flip = (bytes: Uint8Array): Uint8Array => bytes.map((byte, index) => (index === bytes.length - 1 ? byte ^ 1 : byte));

test("notices what was changed in a file", async () => {
  const refuses = (name: string, change: (file: ProofFile) => void) =>
    assert.rejects(recheck(changed(change), engine, deployments), { name });
  await refuses("AnswerChanged", (file) => (file.answer.data = flip(file.answer.data)));
  await refuses("AnswerChanged", (file) => (file.answer.block += 1n));
  await refuses("WrongStateRoot", ({ evidence }) => (evidence.proof.nodes = []));
  await refuses("BadSignature", ({ evidence }) => (evidence.updates.at(-1)!.attested.proposerIndex += 1n));
  // Another question with the same proof.
  await refuses("StorageNotProven", ({ question }) => (question.args = [question.contract]));
});

test("notices other contracts in a file", async () => {
  const edit = (type: string, change: (entry: string) => string) =>
    changed(({ stellar }) => {
      stellar.entries = stellar.entries.map(([entry, liveUntil]) => {
        const { data } = xdr.LedgerEntry.fromXdr(entry, "base64");
        return [data.type === type ? change(entry) : entry, liveUntil];
      });
    });
  const cut = (entry: string): string => {
    const { data } = xdr.LedgerEntry.fromXdr(entry, "base64");
    if (data.type !== "contractCode") return entry;
    const { ext, hash, code } = data.contractCode;
    const other = new xdr.ContractCodeEntry({ ext, hash, code: flip(code) });
    return new xdr.LedgerEntry({
      lastModifiedLedgerSeq: 0,
      data: xdr.LedgerEntryData.contractCode(other),
      ext: xdr.LedgerEntryExt.v0(),
    }).toXdr("base64");
  };
  await assert.rejects(recheck(edit("contractCode", cut), engine, deployments), { name: "OtherContracts" });
  const others = structuredClone(deployments);
  others.wasm.porthole = "00".repeat(32);
  await assert.rejects(recheck(changed(() => {}), engine, others), { name: "OtherContracts" });
});

test("says when something is no proof at all", () => {
  const text = [...files.values()][0]!;
  for (const wrong of ["", "{}", text.slice(0, -100), text.replace("porthole-proof-1", "porthole-proof-2"), text.replace("mainnet", "moonnet")]) {
    assert.throws(() => readProof(wrong), { name: "UnreadableProof" });
  }
});

test("passes a payment on as a link", async () => {
  const { accounts } = demo;
  const safe = fromHex(demoSafe.address);
  const account = await accounts.address(safe);
  const proposal = await accounts.propose(safe, account, transfer(demo.xlm, account, payees[0]!.address, 5n));
  const [first] = demoSafe.owners;
  const signature = signWithKey(fromHex(first!.privateKey), proposal.safeMessage);
  const link = writeLink({ network: "sepolia", safe, payment: { entry: proposal.entry, signatures: [signature.bytes] } });
  assert.match(link, /^safe=sepolia%3A0x[0-9a-f]{40}&pay=/);

  const { payment } = readLink(`#${link}`)!;
  assert.deepEqual(payment!.signatures, [signature.bytes]);
  const restored = await accounts.restore(safe, payment!.entry);
  assert.deepEqual(restored.request, proposal.request);
  assert.equal(toHex(restored.safeMessage), toHex(proposal.safeMessage));
  assert.equal(restored.expires, proposal.expires);

  const other = fromHex("0x1111111111111111111111111111111111111111");
  await assert.rejects(accounts.restore(other, payment!.entry), { name: "OtherAccount" });
  assert.deepEqual(readLink(writeLink({ network: "mainnet", safe })), { network: "mainnet", safe });
  for (const nothing of ["#own-safe", "", "#"]) assert.equal(readLink(nothing), null);
  for (const wrong of [link.slice(0, -2), link.replace("sepolia", "moon"), link.replace("pay=", "pay=x"), link.slice(link.indexOf("pay="))]) {
    assert.throws(() => readLink(wrong), { name: "BrokenLink" });
  }
});
