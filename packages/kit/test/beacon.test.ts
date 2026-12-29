/** The kit's own encodings, checked offline on `vectors/beacon/`, which real nodes produced. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { bls12_381 } from "@noble/curves/bls12-381.js";
import {
  batches,
  bringsCommittee,
  headerRlp,
  instructionsOf,
  TRANSACTION_LIMITS,
  type ApiUpdate,
  type RpcBlock,
} from "../src/beacon/index.ts";
import * as scval from "../src/scval.ts";
import { uncompressKey } from "../src/beacon/bls.ts";
import { branchRoot, exactBranch, headerRoot, ZERO } from "../src/beacon/ssz.ts";
import { equal, fromHex, toHex } from "../src/bytes.ts";
import { fromJson, type Json } from "../src/json.ts";
import { forkAt, networks, withSchedule } from "../src/networks.ts";
import type { Checkpoint, Update } from "../src/types.ts";

interface Recording {
  checkpoint: Checkpoint;
  periodUpdates: Update[];
  finalityUpdate: Update;
}

const load = (name: string) => {
  const json = JSON.parse(readFileSync(new URL(`../../../vectors/beacon/${name}.json`, import.meta.url), "utf8"));
  return { recording: fromJson<Recording>(json as Json), blocks: json.blocks as RpcBlock[] };
};

for (const name of ["mainnet", "sepolia"] as const) {
  const { recording, blocks } = load(name);
  const updates = [...recording.periodUpdates, recording.finalityUpdate];

  test(`${name}: headers rebuilt from a node's JSON hash to the block hash`, () => {
    const proofs = [recording.checkpoint.execution, ...updates.map((update) => update.execution)];
    blocks.forEach((block, index) => {
      const header = headerRlp(block);
      assert.ok(equal(keccak_256(header), fromHex(block.hash)), block.hash);
      assert.ok(equal(header, proofs[index]!.header));
      // Mainnet is before Glamsterdam, Sepolia after: 21 fields or 23.
      assert.equal(block.slotNumber !== undefined, name === "sepolia");
    });
  });

  test(`${name}: finality branches lead to the attested state`, () => {
    for (const update of updates) {
      const gindex = networks[name].forks[update.attestedFork]!.layout.finalizedRoot;
      const branch = Array.from({ length: update.finalityBranch.length / 32 }, (_, index) =>
        update.finalityBranch.slice(index * 32, index * 32 + 32),
      );
      assert.ok(equal(branchRoot(headerRoot(update.finalized), branch, gindex), update.attested.stateRoot));
      assert.equal(update.attestedFork, forkAt(networks[name], update.attested.slot));
    }
  });
}

test("long catch-ups are cut into transactions in order", () => {
  const { recording } = load("sepolia");
  const updates = [...recording.periodUpdates, recording.finalityUpdate];
  const many = Array.from({ length: 5 }, () => updates).flat();
  for (const limits of [{ bytes: 40_000, instructions: 1e9 }, { bytes: 1e9, instructions: 100_000_000 }]) {
    const cut = batches(many, limits);
    assert.ok(cut.length > 1 && cut.every((batch) => batch.length > 0));
    assert.deepEqual(cut.flat(), many);
  }
  // Each batch fits, and could not take the first update of the next one.
  const size = (list: Update[]) => list.reduce((sum, update) => sum + scval.update.encode(update).toXdr().length, 0);
  const cost = (list: Update[]) => list.reduce((sum, update) => sum + instructionsOf(update), 0);
  const cut = batches(many);
  cut.forEach((batch, index) => {
    assert.ok(size(batch) <= TRANSACTION_LIMITS.bytes && cost(batch) <= TRANSACTION_LIMITS.instructions);
    const grown = [...batch, ...(cut[index + 1] ?? []).slice(0, 1)];
    if (index + 1 < cut.length) {
      assert.ok(size(grown) > TRANSACTION_LIMITS.bytes || cost(grown) > TRANSACTION_LIMITS.instructions);
    }
  });
  assert.throws(() => batches(updates, { bytes: 1000, instructions: 1e9 }), /does not fit/);
});

test("uncompressed keys are x and y as Stellar takes them", () => {
  const point = bls12_381.G1.Point.BASE.multiply(12345n);
  const uncompressed = uncompressKey(point.toBytes(true));
  const { x, y } = point.toAffine();
  assert.equal(BigInt(toHex(uncompressed.slice(0, 48))), x);
  assert.equal(BigInt(toHex(uncompressed.slice(48))), y);
});

test("a branch padded for a newer fork is cut back, and only zeros are cut", () => {
  const real = [new Uint8Array(32).fill(1), new Uint8Array(32).fill(2)];
  assert.equal(exactBranch([ZERO, ...real], 6).length, 64);
  assert.throws(() => exactBranch([real[0]!, ...real], 6), /does not fit/);
  assert.throws(() => exactBranch(real, 8), /does not fit/);
});

test("fork dates come from the network when it knows better", () => {
  const { mainnet } = networks;
  const [fulu, gloas] = mainnet.forks.map((fork) => fork.layout.version);
  const slot = 505_600n * 32n;
  assert.equal(forkAt(mainnet, slot), 1);
  const schedule = [
    { version: fulu!, epoch: 411_392n },
    { version: gloas!, epoch: 505_601n },
  ];
  const moved = withSchedule(mainnet, schedule);
  assert.equal(forkAt(moved, slot), 0);
  assert.equal(forkAt(moved, slot + 32n), 1);
  assert.equal(forkAt(withSchedule(mainnet, schedule.slice(0, 1)), slot * 2n), 0);
});

test("a committee is learned from an update signed in its period, final or not", () => {
  const update = (attested: number, finalized: number, signature: number, next = {}) =>
    ({
      attested_header: { beacon: { slot: String(attested) } },
      finalized_header: { beacon: { slot: String(finalized) } },
      signature_slot: String(signature),
      next_sync_committee: next,
    }) as ApiUpdate;
  const start = 10 * 8192;
  assert.ok(bringsCommittee(update(start + 100, start + 30, start + 101), 10n));
  // Nothing was final since the period before. The contract decides whether that lasted long enough.
  assert.ok(bringsCommittee(update(start + 100, start - 5000, start + 101), 10n));
  assert.ok(!bringsCommittee(update(start + 8191, start + 30, start + 8192), 10n));
  assert.ok(!bringsCommittee({ ...update(start + 100, start + 30, start + 101), next_sync_committee: undefined }, 10n));
});
