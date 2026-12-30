/**
 * An answer together with everything that is needed to check it again, without a network: the
 * question, what Ethereum had to prove, the code of the contracts and what they had stored.
 *
 * The contract answers twice. First on Stellar, as for everybody, then here: Stellar's contract host
 * runs the same code on a copy of the ledger. The copy comes from a Stellar server, so it is checked
 * before it counts. The code must hash to what `deployments.json` says and the settings must be
 * those of this kit. The copy also forgets the newest block, so that the light client verifies the
 * validators' signatures here, even if it did so on Stellar before. What remains is who the
 * validators are, and that is compared with Ethereum's servers.
 */
import { Address, hash, xdr } from "@stellar/stellar-sdk";
import { decodeResult, formatValue, revertReason, type AbiFunction, type AbiValue } from "./abi.ts";
import { committeeOf } from "./beacon/index.ts";
import { equal, toHex } from "./bytes.ts";
import type { Deployments } from "./deployments.ts";
import { Refusal } from "./errors.ts";
import { fromJson, toJson, type Json } from "./json.ts";
import { entryXdr, ledgerKey } from "./ledger.ts";
import { contractConfig, networks, periodAt } from "./networks.ts";
import { complete, countBits, Porthole, type Evidence } from "./porthole.ts";
import { questionCall, type PlainQuestion } from "./questions.ts";
import { RecordedStellar, type Invoker, type Snapshot } from "./recorded.ts";
import * as codec from "./scval.ts";
import { leaveOut, RecordedEthereum } from "./source.ts";
import type { Run } from "./stellar.ts";
import { storedValue, type Lie } from "./tamper.ts";
import type { Answer, Outcome, Update } from "./types.ts";

const FORMAT = "porthole-proof-1";

export interface ProofFile {
  question: PlainQuestion;
  answer: Answer;
  evidence: Evidence;
  /** The part of Stellar's ledger that the contracts looked at, and its time. */
  stellar: Snapshot;
}

/** Whether Ethereum's servers name the same validators as the light client in a file. */
export type Validators = "confirmed" | "not compared";

export interface Proven extends ProofFile {
  fn: AbiFunction;
  values: AbiValue[];
  /** How many of the 512 validators signed the block. */
  signers: number;
  instructions: number;
}

/** Asks the contract on Stellar and here, and refuses unless both say the same. */
export async function prove(
  porthole: Porthole,
  engine: Invoker,
  deployments: Deployments,
  question: PlainQuestion,
): Promise<Proven> {
  const { call } = questionCall(question);
  const { evidence, growing } = await porthole.gather(call, { whole: true });
  const run = await complete(evidence, growing, async () => {
    // In a transaction nobody would send what is saved on Stellar already.
    const proof = await leaveOut(evidence.proof, (hashes) => porthole.storedCodes(hashes));
    return porthole.askWith(call, { ...evidence, proof });
  });
  if (!run.value) throw Refusal.of(run);
  const answer = porthole.decode(run);

  const newest = evidence.updates.at(-1);
  if (!newest) throw new Refusal("ServersBehind");
  const { ethereum } = porthole.addresses;
  // If the light client on Stellar knows the block already, it did not look at the validators there.
  const read = new Map([...run.footprint, ...committeeKeys(ethereum, evidence.updates)].map((key) => [key.toXdr("base64"), key]));
  const copy = forget(await porthole.stellar.copy([...read.values()]), ethereum, newest);
  const file = { question, answer, evidence, stellar: copy };
  const here = await ask(file, engine, deployments, evidence);
  if (!here.value) throw Refusal.of(here);
  if (!sameAnswer(porthole.decode(here), answer)) throw new Refusal("AnswersDiffer");
  const used = new Set(here.footprint.map((key) => key.toXdr("base64")));
  const entries = copy.entries.filter(([entry]) => used.has(ledgerKey(dataOf(entry)).toXdr("base64")));
  return describe({ ...file, stellar: { ...copy, entries } }, here);
}

/** Lets the contracts in a file answer again. Refuses if anything in it was changed. */
export async function recheck(file: ProofFile, engine: Invoker, deployments: Deployments): Promise<Proven> {
  const run = await ask(file, engine, deployments, file.evidence);
  if (!run.value) throw Refusal.of(run);
  if (!sameAnswer(codec.answer.decode(run.value), file.answer)) throw new Refusal("AnswerChanged");
  return describe(file, run);
}

/** What the contracts say if somebody lies to them. Null if the answer is the true one nevertheless. */
export async function tamper(
  file: ProofFile,
  lie: Lie,
  engine: Invoker,
  deployments: Deployments,
): Promise<{ told: Evidence; refusal: Refusal | null }> {
  const told = lie.tell(file.evidence, storedValue(file.evidence, file.answer.data));
  const run = await ask(file, engine, deployments, told);
  if (!run.value) return { told, refusal: Refusal.of(run) };
  if (!sameAnswer(codec.answer.decode(run.value), file.answer)) throw new Error("a lie changed the answer");
  return { told, refusal: null };
}

/** Compares the validators that the light client in the file trusts with those that Ethereum's servers name. */
export async function compareValidators({ question, stellar }: ProofFile): Promise<Validators> {
  const network = networks[question.network];
  for (const [entry] of stellar.entries) {
    const data = dataOf(entry);
    if (data.type !== "contractData" || data.contractData.key.type !== "scvVec") continue;
    const [name, period] = data.contractData.key.vec ?? [];
    if (name?.type !== "scvSymbol" || name.sym.toString() !== "Committee" || !period) continue;
    const trusted = codec.committee.decode(data.contractData.val);
    const real = await committeeOf(network, codec.u64.decode(period)).catch(() => null);
    if (!real) return "not compared";
    if (!equal(trusted.keysRoot, real.keysRoot) || !equal(trusted.aggregate, real.aggregate)) {
      throw new Refusal("OtherValidators");
    }
  }
  return "confirmed";
}

export function writeProof({ question, answer, evidence, stellar }: ProofFile): string {
  return JSON.stringify({ format: FORMAT, question, answer: toJson(answer), evidence: toJson(evidence), stellar });
}

export function readProof(text: string): ProofFile {
  try {
    const { format, question, answer, evidence, stellar } = JSON.parse(text) as Record<string, Json>;
    if (format !== FORMAT) throw new Error(`the format is ${String(format)}`);
    const file = {
      question: question as unknown as PlainQuestion,
      answer: fromJson<Answer>(answer!),
      evidence: fromJson<Evidence>(evidence!),
      stellar: stellar as unknown as Snapshot,
    };
    // These throw if something is missing or has the wrong length.
    questionCall(file.question);
    codec.vec(codec.update).encode(file.evidence.updates);
    codec.proof.encode(file.evidence.proof);
    file.stellar.entries.forEach(([entry]) => dataOf(entry));
    if (!(file.question.network in networks)) throw new Error("the network is unknown");
    return file;
  } catch (error) {
    throw new Refusal("UnreadableProof", error instanceof Error ? error.message : undefined);
  }
}

function describe(file: ProofFile, run: Run): Proven {
  const { fn } = questionCall(file.question);
  return {
    ...file,
    fn,
    values: valuesOf(fn, file.answer),
    signers: countBits(file.evidence.updates.at(-1)!.participation),
    instructions: run.instructions,
  };
}

function valuesOf(fn: AbiFunction, { outcome, data }: Answer): AbiValue[] {
  if (outcome !== "Returned") return [];
  // Ethereum answers a call to an address without code with nothing, as if all were well.
  if (data.length === 0 && fn.outputs.length > 0) throw new Refusal("NobodyAnswers");
  try {
    return decodeResult(fn, data);
  } catch {
    throw new Refusal("OtherReturnType");
  }
}

async function ask(file: ProofFile, engine: Invoker, deployments: Deployments, evidence: Evidence): Promise<Run> {
  const { question, stellar } = file;
  expectOurs(file, deployments);
  const nothingElse = new RecordedEthereum({ updates: [], calls: [] });
  const here = new RecordedStellar(engine, stellar);
  const porthole = new Porthole(here, nothingElse, deployments.chains[question.network]);
  return porthole.askWith(questionCall(question).call, evidence);
}

const sameAnswer = (a: Answer, b: Answer): boolean =>
  codec.answer.encode(a).toXdr("base64") === codec.answer.encode(b).toXdr("base64");

const dataOf = (entry: string): xdr.LedgerEntryData => xdr.LedgerEntry.fromXdr(entry, "base64").data;

const setting = (name: string): string => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]).toXdr("base64");

/** Refuses a copy of the ledger with other contracts, or with the right ones that were set up differently. */
function expectOurs({ question, stellar }: ProofFile, { chains, precompiles, wasm }: Deployments): void {
  const { ethereum, porthole } = chains[question.network];
  const address = (contract: string) => Address.fromString(contract).toScVal();
  const expected = new Map([
    [ethereum, { code: wasm.porthole_ethereum, settings: { Config: codec.config.encode(contractConfig(networks[question.network])) } }],
    [
      porthole,
      {
        code: wasm.porthole,
        settings: {
          Ethereum: address(ethereum),
          Precompiles: address(precompiles),
          ChainId: codec.u64.encode(networks[question.network].chainId),
        },
      },
    ],
    [precompiles, { code: wasm.porthole_precompiles, settings: {} }],
  ]);
  for (const [entry] of stellar.entries) {
    const data = dataOf(entry);
    if (data.type === "contractCode") {
      if (!equal(hash(data.contractCode.code), data.contractCode.hash.toBytes())) throw new Refusal("OtherContracts");
    }
    if (data.type !== "contractData" || data.contractData.val.type !== "scvContractInstance") continue;
    const { executable, storage } = data.contractData.val.instance;
    const ours = expected.get(Address.fromScAddress(data.contractData.contract).toString());
    const code = executable.type === "contractExecutableWasm" ? toHex(executable.wasmHash.toBytes()).slice(2) : null;
    if (!ours || code !== ours.code) throw new Refusal("OtherContracts");
    const found = new Map((storage ?? []).map(({ key, val }) => [key.toXdr("base64"), val.toXdr("base64")]));
    for (const [name, value] of Object.entries(ours.settings)) {
      if (found.get(setting(name)) !== (value as xdr.ScVal).toXdr("base64")) throw new Refusal("OtherContracts");
    }
  }
}

/** Where the light client keeps the validators who signed these updates. */
function committeeKeys(lightClient: string, updates: Update[]): xdr.LedgerKey[] {
  return updates.map(({ signatureSlot }) => {
    const key = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Committee"), codec.u64.encode(periodAt(signatureSlot))]);
    const contract = Address.fromString(lightClient).toScAddress();
    const durability = xdr.ContractDataDurability.persistent;
    return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability }));
  });
}

/** The ledger as if the light client had not heard of the block in `update` yet. */
function forget(snapshot: Snapshot, lightClient: string, { finalized }: Update): Snapshot {
  const older = ({ key, val }: xdr.ScMapEntry): xdr.ScMapEntry => {
    if (key.toXdr("base64") !== setting("Latest")) return new xdr.ScMapEntry({ key, val });
    const block = codec.block.decode(val);
    const beaconSlot = block.beaconSlot < finalized.slot ? block.beaconSlot : finalized.slot - 1n;
    return new xdr.ScMapEntry({ key, val: codec.block.encode({ ...block, beaconSlot }) });
  };
  const entries = snapshot.entries.map(([entry, liveUntil]): [string, number | null] => {
    const data = dataOf(entry);
    if (data.type !== "contractData" || data.contractData.val.type !== "scvContractInstance") return [entry, liveUntil];
    const { contract, val } = data.contractData;
    if (Address.fromScAddress(contract).toString() !== lightClient) return [entry, liveUntil];
    const { executable, storage } = val.instance;
    const instance = new xdr.ScContractInstance({ executable, storage: (storage ?? []).map(older) });
    const changed = new xdr.ContractDataEntry({ ...data.contractData, val: xdr.ScVal.scvContractInstance(instance) });
    return [entryXdr(xdr.LedgerEntryData.contractData(changed)), liveUntil];
  });
  return { ...snapshot, entries };
}

/** What an answer says, for people. */
export function answerText({ outcome, data }: { outcome: Outcome; data: Uint8Array }, values: AbiValue[]): string {
  if (outcome === "Returned") return values.length > 0 ? values.map(formatValue).join(", ") : toHex(data);
  if (outcome === "Halted") return "the Ethereum contract broke off";
  return `the Ethereum contract refused: ${revertReason(data) ?? toHex(data)}`;
}
