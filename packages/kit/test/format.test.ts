/** Checks the kit against `vectors/format.json`, which the Rust SDK made (`tests/format.rs`). */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { xdr } from "@stellar/stellar-sdk";
import { fromJson, toJson, type Json } from "../src/json.ts";
import * as scval from "../src/scval.ts";
import type { Missing, Update } from "../src/types.ts";

interface Entry {
  type: string;
  name: string;
  value: Json;
  xdr: string;
  topics?: string[];
}

const codecs: Record<string, scval.Codec<unknown>> = {
  Fork: scval.fork,
  Config: scval.config,
  BeaconHeader: scval.beaconHeader,
  ExecutionProof: scval.executionProof,
  Committee: scval.committee,
  CommitteeProof: scval.committeeProof,
  AbsentKey: scval.absentKey,
  Checkpoint: scval.checkpoint,
  Update: scval.update,
  Rules: scval.rules,
  Block: scval.block,
  Call: scval.call,
  Proof: scval.proof,
  Outcome: scval.outcome,
  Answer: scval.answer,
  EthereumError: scval.ethereumError,
  PortholeError: scval.portholeError,
} as Record<string, scval.Codec<unknown>>;

const { entries } = JSON.parse(readFileSync(new URL("../../../vectors/format.json", import.meta.url), "utf8")) as {
  entries: Entry[];
};
const parse = (base64: string) => xdr.ScVal.fromXdr(base64, "base64");

test("every type of crates/types has a vector", () => {
  const types = new Set(entries.map((entry) => entry.type));
  for (const type of [...Object.keys(codecs), "Missing"]) assert.ok(types.has(type), type);
});

for (const entry of entries) {
  test(`${entry.type}: ${entry.name}`, () => {
    if (entry.type === "Missing") {
      const { topics, data } = scval.missing.encode(fromJson<Missing>(entry.value));
      assert.deepEqual(topics.map((topic) => topic.toXdr("base64")), entry.topics);
      assert.equal(data.toXdr("base64"), entry.xdr);
      assert.deepEqual(toJson(scval.missing.decode(entry.topics!.map(parse), parse(entry.xdr))), entry.value);
      return;
    }
    const codec = codecs[entry.type]!;
    assert.equal(codec.encode(fromJson(entry.value)).toXdr("base64"), entry.xdr);
    assert.deepEqual(toJson(codec.decode(parse(entry.xdr))), entry.value);
  });
}

test("values of another shape are refused", () => {
  const sample = entries.find((entry) => entry.name === "update with the next committee")!;
  const update = fromJson<Update>(sample.value);
  assert.throws(() => scval.update.encode({ ...update, participation: new Uint8Array(63) }), /expected 64 bytes/);
  assert.throws(() => scval.u64.encode(1n << 64n), /not a u64/);
  const twice = scval.update.encode(update);
  const map = (twice as xdr.ScValMap).map!;
  const index = map.findIndex((item) => item.key.toXdr("base64") === xdr.ScVal.scvSymbol("next_committee").toXdr("base64"));
  const committee = (map[index]!.val as xdr.ScValVec).vec![0]!;
  map[index] = new xdr.ScMapEntry({ key: map[index]!.key, val: xdr.ScVal.scvVec([committee, committee]) });
  assert.throws(() => scval.update.decode(xdr.ScVal.scvMap(map)), /at most one/);
  assert.throws(() => scval.block.decode(parse(sample.xdr)), /expected 12 fields/);
});
