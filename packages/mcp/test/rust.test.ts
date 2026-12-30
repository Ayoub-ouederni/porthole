/**
 * Writes contracts, compiles them and lets Stellar's own contract host run them. Needs Rust and the
 * Stellar CLI, so it is not part of `npm test`: `npm run test:contracts`.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Address, hash, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { decodeResult, encodeCall, parseFunction, parseValue, type AbiValue, type Type } from "../../kit/src/abi.ts";
import { toHex } from "../../kit/src/bytes.ts";
import { Demo, type DemoRecording } from "../../kit/src/demo.ts";
import { Engine } from "../../kit/src/engine.ts";
import { fromJson, type Json } from "../../kit/src/json.ts";
import { entryXdr } from "../../kit/src/ledger.ts";
import { questions } from "../../kit/src/questions.ts";
import { RecordedStellar, type Snapshot } from "../../kit/src/recorded.ts";
import * as codec from "../../kit/src/scval.ts";
import { compile } from "../src/compile.ts";
import { writeContract, type Written } from "../src/rust.ts";

const root = new URL("../../../", import.meta.url);
const repository = fileURLToPath(root);
const engine = await Engine.load(await readFile(new URL("wasm/stellar_host.wasm", root)));
const recording = JSON.parse(await readFile(new URL("recordings/demo.json", root), "utf8")) as Json;
const { snapshot } = fromJson<DemoRecording>(recording);

const ASKED = "0x7712c34205737192402172409a8F7ccef8aA2AEc";
const OWNER = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const porthole = Address.contract(new Uint8Array(32).fill(1)).toString();
const generated = Address.contract(new Uint8Array(32).fill(2)).toString();
const noEvidence = [codec.vec(codec.update).encode([]), codec.u64.encode(0n), codec.proof.encode({ nodes: [], codes: [], storedCodes: [] })];

/** Answers every question with the question's own arguments. */
const mirror = await build({
  crate: "mirror",
  name: "update_and_call",
  returns: "Answer",
  isDecoded: true,
  files: [
    { path: "Cargo.toml", text: writeContract({ ...wish("mirror()", []), name: "mirror" }).files[0]!.text },
    {
      path: "src/lib.rs",
      text: `#![no_std]
use porthole_types::{Answer, Call, Outcome, Proof, Update};
use soroban_sdk::{contract, contractimpl, Env, Vec};

#[contract]
pub struct Mirror;

#[contractimpl]
impl Mirror {
    pub fn update_and_call(_env: Env, _updates: Vec<Update>, _block: u64, call: Call, _proof: Proof, _max_age: u64) -> Answer {
        assert!(call.gas == 16_777_216);
        Answer { outcome: Outcome::Returned, data: call.data.slice(4..), block: 1, timestamp: 1, gas_used: 1 }
    }
}
`,
    },
  ],
});

function wish(text: string, args: string[]) {
  return { network: "mainnet" as const, contract: ASKED, function: text, args, porthole };
}

async function build(written: Written): Promise<Uint8Array> {
  const compiled = await compile(written, repository);
  if (compiled.state !== "compiled") throw new Error(`${written.name}: ${compiled.state}. ${compiled.reason}`);
  return compiled.wasm;
}

/** The entries of a contract on Stellar's ledger. */
function contractEntries(address: string, wasm: Uint8Array, storage: [xdr.ScVal, xdr.ScVal][]): Snapshot["entries"] {
  const wasmHash = new xdr.Hash(hash(wasm));
  const instance = new xdr.ScContractInstance({
    executable: xdr.ContractExecutable.contractExecutableWasm(wasmHash),
    storage: storage.map(([key, val]) => new xdr.ScMapEntry({ key, val })),
  });
  const data = new xdr.ContractDataEntry({
    ext: xdr.ExtensionPoint.v0(),
    contract: Address.fromString(address).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
    val: xdr.ScVal.scvContractInstance(instance),
  });
  const code = new xdr.ContractCodeEntry({ ext: xdr.ContractCodeEntryExt.v0(), hash: wasmHash, code: wasm });
  const liveUntil = snapshot.ledger.sequence + 100_000;
  return [
    [entryXdr(xdr.LedgerEntryData.contractData(data)), liveUntil],
    [entryXdr(xdr.LedgerEntryData.contractCode(code)), liveUntil],
  ];
}

/** `Mirror` in the place of Porthole, and the generated contract that asks it. */
function stage(wasm: Uint8Array): RecordedStellar {
  const setting: [xdr.ScVal, xdr.ScVal] = [xdr.ScVal.scvSymbol("PORTHOLE"), Address.fromString(porthole).toScVal()];
  const entries = [...contractEntries(porthole, mirror, []), ...contractEntries(generated, wasm, [setting])];
  return new RecordedStellar(engine, { ...snapshot, entries });
}

/** A value as a parameter of the generated function. */
function toStellar(type: Type, value: AbiValue): xdr.ScVal {
  if (type.kind === "uint" || type.kind === "int") {
    const size = type.bits <= 32 ? 32 : type.bits <= 64 ? 64 : type.bits <= 128 ? 128 : 256;
    return nativeToScVal(value, { type: `${type.kind === "uint" ? "u" : "i"}${size}` });
  }
  if (typeof value === "boolean") return xdr.ScVal.scvBool(value);
  if (value instanceof Uint8Array) return xdr.ScVal.scvBytes(value);
  throw new Error(`${type.name} cannot be a parameter`);
}

/** The same value has the same text, whether the kit read it or the contract. */
function plain(value: unknown): unknown {
  if (value instanceof Uint8Array) return toHex(value);
  if (Array.isArray(value)) return value.map(plain);
  return typeof value === "number" ? String(value) : typeof value === "bigint" ? String(value) : value;
}

/** Sends `values` through the generated contract and the mirror, and wants them back. */
async function comesBack(types: string, values: string[], how: "parameters" | "written", expectDecoded = true): Promise<void> {
  const text = `echo(${types})(${types})`;
  const fn = parseFunction(text);
  const args = how === "parameters" ? values.map((_, index) => `$arg${index}`) : values;
  const written = writeContract(wish(text, args));
  assert.equal(written.isDecoded, expectDecoded);
  formatted(written);
  const stellar = stage(await build(written));
  const parsed = fn.inputs.map((type, index) => parseValue(type, values[index]!));
  const parameters = how === "parameters" ? parsed.map((value, index) => toStellar(fn.inputs[index]!, value)) : [];
  const run = await stellar.simulate({ contract: generated, method: written.name, args: [...parameters, ...noEvidence] });
  assert.ok(run.value, `${types}: ${run.failure?.name} ${run.failure?.detail ?? ""}`);
  const answer = encodeCall(fn, parsed).slice(4);
  const read: unknown = scValToNative(run.value);
  if (!expectDecoded) return assert.equal(plain(read), toHex(answer));
  const expected = decodeResult(fn, answer);
  assert.deepEqual(plain(read), plain(expected.length === 1 ? expected[0] : expected));
}

/** What a person would get from `cargo fmt`. */
function formatted(written: Written): void {
  const code = written.files.find(({ path }) => path === "src/lib.rs")!.text;
  const clean = execFileSync("rustfmt", ["--edition", "2021", "--emit", "stdout"], { input: code, encoding: "utf8" });
  assert.equal(code, clean, `${written.name} is not formatted`);
}

const NEGATIVE = String(-(2n ** 255n));
const LARGE = String(2n ** 256n - 1n);

test("every single value, as a parameter and in the answer", () =>
  comesBack(
    "uint8,uint32,uint64,uint128,uint256,int24,int64,int128,int256,bool,address,bytes4",
    ["255", "4294967295", String(2n ** 64n - 1n), String(2n ** 128n - 1n), LARGE, "-8388608", String(-(2n ** 63n)), String(-(2n ** 127n)), NEGATIVE, "true", OWNER, "0x1626ba7e"],
    "parameters",
  ));

test("the other widths", () =>
  comesBack("uint24,uint40,uint96,uint160,int8,int56,int88,int136,bytes32,bytes1,bool", [
    ...["16777215", "1", "79228162514264337593543950335", "5", "-1", "-2", "-3", "-4", `0x${"ab".repeat(32)}`, "0xff", "false"],
  ], "parameters"));

test("texts, lists and groups", () =>
  comesBack(
    "bytes,string,uint256[],address[],bytes32[2],(uint256,bool),(uint8,address)[],int24[],uint64[2][],(bool)",
    [
      ...["0x010203", "Porthole", `[1,${LARGE}]`, `[${OWNER},${ASKED}]`, `[0x${"11".repeat(32)},0x${"22".repeat(32)}]`],
      ...["(7,true)", `[(1,${OWNER}),(2,${ASKED})]`, "[-1,2,-3]", "[[1,2],[3,4],[5,6]]", "(true)"],
    ],
    "written",
  ));

test("empty texts and lists", () => comesBack("bytes,string,uint256[]", ["0x", "", "[]"], "written"));

/** Runs `text` with parameters and gives the answer, or null if the contract fails. */
async function asked(text: string, args: string[], calls: string[][], contract = ASKED): Promise<unknown[]> {
  const written = writeContract({ ...wish(text, args), contract });
  formatted(written);
  const stellar = stage(await build(written));
  const types = new Map(parseFunction(text).inputs.map((type, index) => [args[index]!, type]));
  const answers = [];
  for (const values of calls) {
    const parameters = [...types.values()].map((type, index) => toStellar(type, parseValue(type, values[index]!)));
    const run = await stellar.simulate({ contract: generated, method: written.name, args: [...parameters, ...noEvidence] });
    answers.push(run.value && plain(scValToNative(run.value)));
  }
  return answers;
}

test("answers around the width at which rustfmt breaks a line", () => {
  const types = ["bool", "address", "uint8", "uint256", "bytes4"];
  for (let first = 0; first < types.length; first++) {
    for (let count = 2; count <= 5; count++) {
      const list = Array.from({ length: count }, (_, index) => types[(first + index) % types.length]).join();
      formatted(writeContract(wish(`f()(${list})`, [])));
    }
  }
});

test("a parameter that is used more than once", async () => {
  const both = await asked("echo(address,bytes4,address,bytes4)(address,bytes4,address,bytes4)", ["$who", "$what", "$who", "$what"], [[OWNER, "0x01020304"]], "$who");
  assert.deepEqual(both, [[OWNER.toLowerCase(), "0x01020304", OWNER.toLowerCase(), "0x01020304"]]);
});

test("fails on a value that its type does not allow", async () => {
  const [address, selector] = [String(2n ** 160n - 1n), String(0x01020304n << 224n)];
  const answers = await asked("echo(uint256,uint256,uint256)(bool,address,bytes4)", ["$a", "$b", "$c"], [
    ["1", address, selector],
    ["2", address, selector],
    ["1", String(2n ** 160n), selector],
    ["1", address, String(BigInt(selector) + 1n)],
  ]);
  assert.deepEqual(answers, [[true, `0x${"ff".repeat(20)}`, "0x01020304"], null, null, null]);
});

test("one value alone", () => comesBack("address[]", [`[${OWNER}]`], "written"));

test("what has no counterpart comes back as bytes", () => comesBack("string[],uint256", ['["a","bc"]', "5"], "written", false));

test("asks the real Porthole", async () => {
  const demo = Demo.recorded(engine, recording);
  const question = questions[0]!;
  const written = writeContract({ ...question, porthole: demo.deployments.chains.mainnet.porthole });
  formatted(written);
  const setting: [xdr.ScVal, xdr.ScVal] = [
    xdr.ScVal.scvSymbol("PORTHOLE"),
    Address.fromString(demo.deployments.chains.mainnet.porthole).toScVal(),
  ];
  const entries = [...snapshot.entries, ...contractEntries(generated, await build(written), [setting])];
  const { evidence } = (await demo.ask(question)).reply;
  const args = [codec.vec(codec.update).encode(evidence.updates), codec.u64.encode(evidence.block), codec.proof.encode(evidence.proof)];
  const run = await new RecordedStellar(engine, { ...snapshot, entries }).simulate({ contract: generated, method: written.name, args });
  assert.ok(run.value, run.failure?.name);
  const { values } = await demo.ask(question);
  assert.deepEqual(plain(scValToNative(run.value)), plain(values.length === 1 ? values[0] : values));
});

test("says what is wrong with a request", () => {
  const refuses = (name: string, change: Partial<Parameters<typeof writeContract>[0]>) =>
    assert.throws(() => writeContract({ ...wish("balanceOf(address)(uint256)", ["$holder"]), ...change }), { name });
  refuses("BadQuestion", { args: [] });
  refuses("BadQuestion", { contract: "USDC" });
  refuses("BadName", { args: ["$proof"] });
  refuses("BadName", { args: ["$Holder"] });
  // The code would call the parameter instead of its own function.
  refuses("BadName", { function: "ownerOf(address)(address)", args: ["$address"] });
  refuses("BadName", { name: "x\"; evil" });
  refuses("UnsupportedParameter", { function: "f(uint256[])(uint256)", args: ["$many"] });
});

test("code that is wrong is called broken", async () => {
  const written = writeContract(wish("totalSupply()(uint256)", []));
  written.files[1]!.text = written.files[1]!.text.replace("U256::from_be_bytes", "U256::from_nowhere");
  const compiled = await compile(written, repository);
  assert.equal(compiled.state, "broken");
  assert.match(compiled.state === "broken" ? compiled.reason : "", /^error\[E0599\].*from_nowhere/);
});
