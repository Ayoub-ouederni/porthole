/** Answers that are kept in a file, and payments that are passed on as a link. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { Address, xdr } from "@stellar/stellar-sdk";
import { rlp } from "../src/beacon/execution.ts";
import { concat, fromHex, toHex } from "../src/bytes.ts";
import { Demo } from "../src/demo.ts";
import { Engine } from "../src/engine.ts";
import type { Json } from "../src/json.ts";
import { entryXdr } from "../src/ledger.ts";
import { readLink, writeLink } from "../src/payment-link.ts";
import { Porthole } from "../src/porthole.ts";
import { answerText, compareValidators, prove, readProof, recheck, tamper, writeProof, type ProofFile } from "../src/proof-file.ts";
import { demoSafe, payees, questionCall, questions } from "../src/questions.ts";
import { RecordedStellar } from "../src/recorded.ts";
import { signWithKey, transfer } from "../src/safe.ts";
import * as codec from "../src/scval.ts";
import { RecordedEthereum } from "../src/source.ts";
import { lies } from "../src/tamper.ts";
import type { Block } from "../src/types.ts";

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

/** Code that answers 1 to everything, and the state of an Ethereum on which it is the contract that is asked. */
function invented({ question }: ProofFile): { code: Uint8Array; hash: Uint8Array; leaf: Uint8Array; root: Uint8Array } {
  const code = fromHex("0x600160005260206000f3");
  const hash = keccak_256(code);
  const noStorage = fromHex("0x56e81f171bcc55a6ff8345e692c0f86e5b48e01b996cadc001622fb5e363b421");
  const account = rlp([Uint8Array.of(1), new Uint8Array(), noStorage, hash]);
  const leaf = rlp([concat([Uint8Array.of(0x20), keccak_256(questionCall(question).call.to)]), account]);
  return { code, hash, leaf, root: keccak_256(leaf) };
}

/** An entry that a contract would keep for good, or for a while. */
function kept(contract: string, key: xdr.ScVal, val: xdr.ScVal, durability: "persistent" | "temporary"): [string, number] {
  const address = Address.fromString(contract).toScAddress();
  const entry = { ext: xdr.ExtensionPoint.v0(), contract: address, key, durability: xdr.ContractDataDurability[durability], val };
  return [entryXdr(xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry(entry))), 2 ** 31];
}

/** Changes what the light client in a file keeps with itself. */
function withStorage(file: ProofFile, change: (storage: xdr.ScMapEntry[]) => xdr.ScMapEntry[]): void {
  const { ethereum } = deployments.chains[file.question.network];
  file.stellar.entries = file.stellar.entries.map(([entry, liveUntil]) => {
    const { data } = xdr.LedgerEntry.fromXdr(entry, "base64");
    if (data.type !== "contractData" || data.contractData.val.type !== "scvContractInstance") return [entry, liveUntil];
    if (Address.fromScAddress(data.contractData.contract).toString() !== ethereum) return [entry, liveUntil];
    const { executable, storage } = data.contractData.val.instance;
    const val = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage: change(storage!) }));
    return [entryXdr(xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({ ...data.contractData, val }))), liveUntil];
  });
}

const LATEST = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Latest")]).toXdr("base64");

/** Changes the block that the light client in a file calls the newest. */
function withLatest(file: ProofFile, change: (block: Block) => Block): Block {
  let latest: Block | undefined;
  withStorage(file, (storage) =>
    storage.map(({ key, val }) => {
      if (key.toXdr("base64") !== LATEST) return new xdr.ScMapEntry({ key, val });
      latest = change(codec.block.decode(val));
      return new xdr.ScMapEntry({ key, val: codec.block.encode(latest) });
    }),
  );
  return latest!;
}

/** Forgeries by somebody who knows the contracts well. Each invents what they had proven before. */
const forgeries: Record<string, { refusal: string; forge: (file: ProofFile) => void }> = {
  "a newest block": {
    refusal: "WrongStateRoot",
    forge(file) {
      const { code, leaf, root } = invented(file);
      const { slot } = file.evidence.updates.at(-1)!.finalized;
      const { number } = withLatest(file, (block) => ({ ...block, stateRoot: root, beaconSlot: slot }));
      file.evidence = { ...file.evidence, block: number, proof: { nodes: [leaf], codes: [code], storedCodes: [] } };
    },
  },
  "a block that was kept": {
    refusal: "WrongStateRoot",
    forge(file) {
      const { code, leaf, root } = invented(file);
      const latest = withLatest(file, (block) => block);
      const block = { ...latest, number: latest.number - 5n, stateRoot: root };
      const key = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Block"), codec.u64.encode(block.number)]);
      file.stellar.entries.push(kept(deployments.chains.mainnet.ethereum, key, codec.block.encode(block), "temporary"));
      file.evidence = { ...file.evidence, block: block.number, proof: { nodes: [leaf], codes: [code], storedCodes: [] } };
    },
  },
  "a code that was saved": {
    refusal: "CodeNotStored",
    forge(file) {
      const { code } = invented(file);
      const { proof } = file.evidence;
      // All codes of the real proof are left out, and the invented one stands under the name of each.
      const saved = concat([Uint8Array.of(0, 0, 0, code.length), new Uint8Array(Math.ceil(code.length / 8)), code]);
      const storedCodes = proof.codes.map((real) => keccak_256(real));
      const part = codec.struct<{ hash: Uint8Array; part: number }>({ hash: codec.bytesN(32), part: codec.u32 });
      for (const hash of storedCodes) {
        const key = part.encode({ hash, part: 0 });
        file.stellar.entries.push(kept(deployments.chains.mainnet.porthole, key, codec.bytes.encode(saved), "persistent"));
      }
      file.evidence = { ...file.evidence, proof: { ...proof, codes: [], storedCodes } };
    },
  },
};

for (const [what, { refusal, forge }] of Object.entries(forgeries)) {
  test(`does not believe ${what}`, async () => {
    const { question } = readProof([...files.values()][0]!);
    const forged = changed((file) => forge(file));
    // The contracts themselves have to believe it, since they would have checked it before.
    const trusting = new RecordedStellar(engine, forged.stellar);
    const porthole = new Porthole(trusting, new RecordedEthereum({ updates: [], calls: [] }), deployments.chains[question.network]);
    const run = await porthole.askWith(questionCall(question).call, forged.evidence);
    assert.ok(run.value, `the forgery is not good enough: ${run.failure?.name}`);
    forged.answer = porthole.decode(run);
    assert.equal(toHex(forged.answer.data), `0x${"1".padStart(64, "0")}`);
    assert.equal(forged.answer.block, forged.evidence.block);
    await assert.rejects(recheck(readProof(writeProof(forged)), engine, deployments), { name: refusal });
  });
}

test("counts only signatures that somebody verified", async () => {
  const honest = await recheck(changed(() => {}), engine, deployments);
  const boasting = changed(({ evidence }) => {
    const last = evidence.updates.at(-1)!;
    const older = { ...last.finalized, slot: last.finalized.slot - 32n };
    evidence.updates.push({ ...last, finalized: older, participation: new Uint8Array(64).fill(255) });
  });
  assert.equal((await recheck(boasting, engine, deployments)).signers, honest.signers);
  await assert.rejects(recheck(changed(({ evidence }) => (evidence.block += 1n)), engine, deployments), { name: "AnswerChanged" });
});

test("says that no validators were compared if there are none", async () => {
  const file = changed(({ stellar }) => (stellar.entries = []));
  assert.equal(await compareValidators(file), "not compared");
  await assert.rejects(recheck(file, engine, deployments));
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
  const twice = changed((file) => withStorage(file, (storage) => [storage[0]!, ...storage]));
  await assert.rejects(recheck(twice, engine, deployments), { name: "OtherContracts" });
  const others = structuredClone(deployments);
  others.wasm.porthole = "00".repeat(32);
  await assert.rejects(recheck(changed(() => {}), engine, others), { name: "OtherContracts" });
});

test("says when something is no proof at all", () => {
  const text = [...files.values()][0]!;
  for (const wrong of ["", "{}", text.slice(0, -100), text.replace("porthole-proof-1", "porthole-proof-2"), text.replace("mainnet", "moonnet")]) {
    assert.throws(() => readProof(wrong), { name: "UnreadableProof" });
  }
  assert.throws(() => changed(({ evidence }) => (evidence.updates = [])), { name: "UnreadableProof" });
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

  // Somebody on the way could make the approval good for months.
  const { credentials, rootInvocation } = payment!.entry;
  assert.ok(credentials.type === "sorobanCredentialsAddressV2");
  const address = new xdr.SorobanAddressCredentials({ ...credentials.addressV2, signatureExpirationLedger: proposal.expires + 1_000 });
  const longer = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(address),
    rootInvocation,
  });
  await assert.rejects(accounts.restore(safe, longer), { name: "GoodForTooLong" });

  const other = fromHex("0x1111111111111111111111111111111111111111");
  await assert.rejects(accounts.restore(other, payment!.entry), { name: "OtherAccount" });
  assert.deepEqual(readLink(writeLink({ network: "mainnet", safe })), { network: "mainnet", safe });
  for (const nothing of ["#own-safe", "", "#"]) assert.equal(readLink(nothing), null);
  for (const wrong of [link.slice(0, -2), link.replace("sepolia", "moon"), link.replace("pay=", "pay=x"), link.slice(link.indexOf("pay="))]) {
    assert.throws(() => readLink(wrong), { name: "BrokenLink" });
  }
});
