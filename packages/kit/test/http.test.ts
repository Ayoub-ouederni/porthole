import assert from "node:assert/strict";
import { test } from "node:test";
import { firstAnswer } from "../src/beacon/http.ts";
import { failure } from "../src/state.ts";

const urls = ["https://one.test", "https://two.test", "https://three.test"];
const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(resolve, ms, value));

test("asks one endpoint if it is quick", async () => {
  const asked: string[] = [];
  const answer = await firstAnswer(urls, async (url) => {
    asked.push(url);
    return "quick";
  });
  await after(700, null);
  assert.equal(answer, "quick");
  assert.deepEqual(asked, urls.slice(0, 1));
});

test("asks the next one at once after a failure", async () => {
  const start = Date.now();
  const answer = await firstAnswer(urls, async (url) => {
    if (url !== urls[2]) throw new Error("down");
    return url;
  });
  assert.equal(answer, urls[2]);
  assert.ok(Date.now() - start < 300);
});

test("does not wait for a slow one", async () => {
  const start = Date.now();
  const answer = await firstAnswer(urls, (url) => after(url === urls[0] ? 5_000 : 10, url));
  assert.equal(answer, urls[1]);
  assert.ok(Date.now() - start < 1_500);
});

test("takes a slow answer if there is no other", async () => {
  const answer = await firstAnswer(urls, async (url) => {
    if (url !== urls[0]) throw new Error("down");
    return after(900, url);
  });
  assert.equal(answer, urls[0]);
});

test("names every endpoint that failed", async () => {
  await assert.rejects(
    firstAnswer(urls, () => Promise.reject(new Error("down"))),
    /one\.test: down\n {2}two\.test: down\n {2}three\.test: down/,
  );
});

// Every error below is what a public node answered on 29 December 2026.
test("tells a call that failed from a node that did", () => {
  const word = `0x${"00".repeat(31)}2a`;
  assert.deepEqual(failure({ code: 3, message: "execution reverted", data: "0x" }), {
    outcome: "Reverted",
    data: new Uint8Array(),
  });
  assert.equal(failure({ code: 3, message: "execution reverted: \0*", data: word }).data[31], 42);
  for (const [code, message] of [
    [-32000, "invalid opcode: INVALID"],
    [-32000, "invalid opcode: opcode 0xc not defined"],
    [-32000, "invalid jump destination"],
    [-32000, "out of gas"],
    [-32000, "stack underflow (0 <=> 2)"],
    [-32000, "stack limit reached 1024 (1023)"],
    [-32000, "return data out of bounds"],
    [-32003, "EVM error: InvalidFEOpcode"],
    [-32003, "EVM error: StackUnderflow"],
    [-32003, "out of gas: gas required exceeds: 200000"],
  ] as const) {
    assert.equal(failure({ code, message }).outcome, "Halted", message);
  }
  for (const [code, message] of [
    [-32000, "header not found"],
    [-32001, "block not found: 0xfffffff"],
    [-32003, "out of memory: memory limit exceeded during memory expansion"],
    [15, "You reached Public endpoint rate limit, please upgrade to paid plan"],
  ] as const) {
    assert.throws(() => failure({ code, message }), new Error(message));
  }
});
