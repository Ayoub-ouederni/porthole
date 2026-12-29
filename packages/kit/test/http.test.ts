import assert from "node:assert/strict";
import { test } from "node:test";
import { firstAnswer } from "../src/beacon/http.ts";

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
