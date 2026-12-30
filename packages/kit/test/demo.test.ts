/** The recorded demo, from the first question to the payment, in Stellar's own contract host. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { Demo } from "../src/demo.ts";
import { Engine } from "../src/engine.ts";
import type { Json } from "../src/json.ts";
import { demoSafe, payees, questions } from "../src/questions.ts";
import { lies } from "../src/tamper.ts";

const root = new URL("../../../", import.meta.url);
const engine = await Engine.load(await readFile(new URL("wasm/stellar_host.wasm", root)));
const recording = JSON.parse(await readFile(new URL("recordings/demo.json", root), "utf8")) as Json;
const AMOUNT = 250_000_000n;

// Whatever tries to reach a network now fails.
globalThis.fetch = () => Promise.reject(new Error("the demo should not need a network"));
const open = () => Demo.recorded(engine, recording);

for (const question of questions) {
  test(`answers: ${question.title}`, async () => {
    const demo = open();
    const { answer, values, agrees, reply } = await demo.ask(question);
    assert.equal(answer.outcome, "Returned");
    assert.ok(agrees, "an Ethereum server gave another answer");
    assert.ok((values[question.display!.index] as bigint) > 0n);
    assert.ok(reply.signers > 341);
    assert.ok(reply.evidence.updates.length > 0, "the light client learns something new on the way");
  });

  test(`refuses every lie: ${question.title}`, async () => {
    const demo = open();
    const honest = await demo.wholeEvidence(question);
    for (const lie of lies) {
      const { run, outcome } = await demo.tell(lie, question, honest);
      assert.equal(outcome, "refused", lie.title);
      assert.ok(lie.refusals.includes(run.failure!.name), `${lie.title}: ${run.failure!.name}`);
    }
  });
}

test("pays with two owners of the Safe, and with nobody less", async () => {
  const demo = open();
  const people = [...demoSafe.owners, demoSafe.stranger];
  for (const { address } of payees) {
    const proposal = await demo.propose(address, AMOUNT);
    assert.deepEqual(proposal.request.actions, [`Send 25 XLM to ${address}`]);
    // Each number from 0 to 15 stands for one group of the four people.
    for (let group = 0; group < 16; group++) {
      const signers = people.filter((_, index) => group & (1 << index));
      const signatures = signers.map((person) => demo.sign(proposal, person.privateKey));
      const { run } = await demo.accounts.approve(proposal, signatures);
      // The Safe looks at two signatures. Mallory has the highest address, so after two
      // owners that signature is ignored, as on Ethereum.
      const enough = signers.filter((person) => person !== demoSafe.stranger).length >= 2;
      const names = signers.map((person) => person.name).join(" and ");
      assert.equal(run.failure?.name, enough ? undefined : "NotApproved", `signed by ${names || "nobody"}`);
    }
  }
});

test("takes an approval once, and only for what was signed", async () => {
  const demo = open();
  const sign = (proposal: Awaited<ReturnType<Demo["propose"]>>) =>
    demoSafe.owners.slice(0, 2).map((owner) => demo.sign(proposal, owner.privateKey));
  const small = await demo.propose(payees[0]!.address, AMOUNT);
  const large = await demo.propose(payees[0]!.address, 100n * AMOUNT);
  // For the large payment, these are signatures of nobody in particular: another two every time.
  for (let time = 0; time < 20; time++) {
    const other = await demo.propose(payees[0]!.address, AMOUNT);
    const wrong = await demo.accounts.approve(large, sign(other));
    assert.equal(wrong.run.failure?.name, "NotApproved");
  }

  const { entry } = await demo.accounts.approve(small, sign(small));
  assert.equal((await demo.accounts.send(small, entry)).failure, null);
  assert.equal((await demo.accounts.send(small, entry)).failure?.name, "AlreadyUsed");

  const next = await demo.propose(payees[0]!.address, AMOUNT);
  const again = await demo.accounts.approve(next, sign(next));
  assert.equal((await demo.accounts.send(next, again.entry)).failure, null);
});

test("names what a payment lacks as the asset's contract means it", async () => {
  const demo = open();
  // The numbers of these errors are also errors of the light client.
  await assert.rejects(demo.propose(payees[0]!.address, 10n ** 17n), { name: "NotEnoughMoney" });
  await assert.rejects(demo.propose(Keypair.random().publicKey(), 5_000_000n), { name: "TooLittleForNewAccount" });
  await assert.rejects(demo.propose(payees[0]!.address, -1n), { name: "NegativeAmount" });
});
