/**
 * An answer together with everything that is needed to check it again, without a network: the
 * question, what Ethereum had to prove, the code of the contracts and what they had stored.
 *
 * The contract answers twice. First on Stellar, as for everybody, then here: Stellar's contract host
 * runs the same code on a copy of the ledger. The copy comes from a Stellar server, or in a file
 * from anybody, so nothing in it is believed that cannot be checked. The code must hash to what
 * `deployments.json` says and the settings must be those of this kit. What the contracts had found
 * out before is left out: the light client verifies the validators' signatures here, even if it did
 * so on Stellar before. What remains is who the validators are, and that is compared with
 * Ethereum's servers.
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

  if (evidence.updates.length === 0) throw new Refusal("ServersBehind");
  // What comes after it adds nothing to this answer, and nobody would look at its signatures.
  evidence.updates = evidence.updates.slice(0, evidence.updates.indexOf(decisive(evidence.updates)) + 1);
  const { ethereum } = porthole.addresses;
  // If the light client on Stellar knows the block already, it did not look at the validators there.
  const read = new Map([...run.footprint, ...committeeKeys(ethereum, evidence.updates)].map((key) => [key.toXdr("base64"), key]));
  const copy = unproven(await porthole.stellar.copy([...read.values()]), ethereum, evidence.updates);
  const file = { question, answer, evidence, stellar: copy };
  const here = await ask(file, engine, deployments, evidence);
  if (!here.value) throw Refusal.of(here);
  if (!sameAnswer(porthole.decode(here), answer)) throw new Refusal("AnswersDiffer");
  const used = new Set(here.footprint.map((key) => key.toXdr("base64")));
  const entries = copy.entries.filter(([entry]) => used.has(ledgerKey(dataOf(entry)).toXdr("base64")));
  return describe({ ...file, stellar: { ...copy, entries } }, here);
}

/**
 * Lets the contracts in a file answer again. Refuses if anything in it was changed. Somebody who
 * invents validators can sign for them, so this counts together with `compareValidators`.
 */
export async function recheck(file: ProofFile, engine: Invoker, deployments: Deployments): Promise<Proven> {
  if (file.evidence.block !== file.answer.block) throw new Refusal("AnswerChanged");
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
  let compared = 0;
  for (const [entry] of stellar.entries) {
    const data = dataOf(entry);
    const period = data.type === "contractData" ? committeePeriod(data.contractData.key) : null;
    if (data.type !== "contractData" || period === null) continue;
    const trusted = codec.committee.decode(data.contractData.val);
    const real = await committeeOf(network, period).catch(() => null);
    if (!real) return "not compared";
    if (!equal(trusted.keysRoot, real.keysRoot) || !equal(trusted.aggregate, real.aggregate)) {
      throw new Refusal("OtherValidators");
    }
    compared++;
  }
  return compared > 0 ? "confirmed" : "not compared";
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
    if (file.evidence.updates.length === 0) throw new Error("the validators signed nothing");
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
    signers: countBits(decisive(file.evidence.updates).participation),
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
  const addresses = deployments.chains[question.network];
  const nothingElse = new RecordedEthereum({ updates: [], calls: [] });
  const here = new RecordedStellar(engine, unproven(stellar, addresses.ethereum, evidence.updates));
  const porthole = new Porthole(here, nothingElse, addresses);
  // 0 is the block that the light client has just proven.
  return porthole.askWith(questionCall(question).call, { ...evidence, block: 0n });
}

/** The update whose block the light client calls the newest in the end: the first with the latest slot. */
const decisive = (updates: Update[]): Update =>
  updates.reduce((best, update) => (update.finalized.slot > best.finalized.slot ? update : best));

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
    // Of two settings with one name, the contract could read the other.
    if (found.size !== (storage ?? []).length) throw new Refusal("OtherContracts");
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

/** Whose validators the light client keeps under this key, or null if it keeps something else there. */
function committeePeriod(key: xdr.ScVal): bigint | null {
  const [name, period, ...more] = key.type === "scvVec" ? (key.vec ?? []) : [];
  if (name?.type !== "scvSymbol" || name.sym.toString() !== "Committee" || !period || more.length > 0) return null;
  return codec.u64.decode(period);
}

/**
 * The ledger as if the contracts had not found out anything yet: no block that the light client
 * kept, no code that Porthole saved, and a newest block that is older than what `updates` prove.
 * So the light client has to verify them. Only the validators stay, for `compareValidators`.
 */
function unproven(snapshot: Snapshot, lightClient: string, updates: Update[]): Snapshot {
  const proven = decisive(updates).finalized.slot;
  const older = ({ key, val }: xdr.ScMapEntry): xdr.ScMapEntry => {
    if (key.toXdr("base64") !== setting("Latest")) return new xdr.ScMapEntry({ key, val });
    const block = codec.block.decode(val);
    const beaconSlot = block.beaconSlot < proven ? block.beaconSlot : proven - 1n;
    return new xdr.ScMapEntry({ key, val: codec.block.encode({ ...block, beaconSlot }) });
  };
  const entries = snapshot.entries.flatMap(([entry, liveUntil]): Snapshot["entries"] => {
    const data = dataOf(entry);
    if (data.type === "contractCode") return [[entry, liveUntil]];
    if (data.type !== "contractData") return [];
    const { contract, key, val } = data.contractData;
    const isLightClient = Address.fromScAddress(contract).toString() === lightClient;
    if (val.type !== "scvContractInstance") {
      return isLightClient && committeePeriod(key) !== null ? [[entry, liveUntil]] : [];
    }
    if (!isLightClient) return [[entry, liveUntil]];
    const { executable, storage } = val.instance;
    const instance = new xdr.ScContractInstance({ executable, storage: (storage ?? []).map(older) });
    const changed = new xdr.ContractDataEntry({ ...data.contractData, val: xdr.ScVal.scvContractInstance(instance) });
    return [[entryXdr(xdr.LedgerEntryData.contractData(changed)), liveUntil]];
  });
  return { ...snapshot, entries };
}

/** What an answer says, for people. */
export function answerText({ outcome, data }: { outcome: Outcome; data: Uint8Array }, values: AbiValue[]): string {
  if (outcome === "Returned") return values.length > 0 ? values.map(formatValue).join(", ") : toHex(data);
  if (outcome === "Halted") return "the Ethereum contract broke off";
  return `the Ethereum contract refused: ${revertReason(data) ?? toHex(data)}`;
}
