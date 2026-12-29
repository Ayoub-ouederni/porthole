/** The demo without its looks: what the page and `npm run demo` do, live or from a recording. */
import { Address, Asset as StellarAsset, type Keypair } from "@stellar/stellar-sdk";
import { decodeResult, encodeCall, parseFunction, parseValue, type AbiFunction, type AbiValue } from "./abi.ts";
import { equal, fromHex } from "./bytes.ts";
import type { Deployments } from "./deployments.ts";
import { fromJson, type Json } from "./json.ts";
import { networks, type Network } from "./networks.ts";
import { DEFAULT_GAS, Porthole, type Evidence, type Reply } from "./porthole.ts";
import { demoSafe, questions, type Question } from "./questions.ts";
import { RecordedStellar, type Invoker, type Snapshot } from "./recorded.ts";
import { SafeAccounts, signWithKey, transfer, type Proposal, type Signature } from "./safe.ts";
import { LiveEthereum, RecordedEthereum, type EthereumRecording, type EthereumSource } from "./source.ts";
import type { ServerAnswer } from "./state.ts";
import { LiveStellar, type Receipt, type Run, type Stellar } from "./stellar.ts";
import type { Lie } from "./tamper.ts";
import type { Answer, Call } from "./types.ts";

type NetworkName = Network["name"];

/** `recordings/demo.json`, written by `scripts/record-demo.ts`. */
export interface DemoRecording {
  recordedAt: string;
  deployments: Deployments;
  snapshot: Snapshot;
  ethereum: Record<NetworkName, EthereumRecording>;
  /** A payment that was really sent on that day. */
  payment?: Payment;
}

export interface Payment {
  transaction: string;
  /** In stroops. */
  fee: string;
  instructions: number;
}

export interface Asked {
  question: Question;
  fn: AbiFunction;
  call: Call;
  reply: Reply;
  answer: Answer;
  values: AbiValue[];
  /** The answer of an Ethereum server at the same block, or null if none was reached. */
  server: ServerAnswer | null;
  agrees: boolean;
}

/** What a lie starts from. */
export interface Honest {
  call: Call;
  evidence: Evidence;
  /** The answer that this evidence leads to. */
  truth: Uint8Array;
  /** The number in it that matters, 32 bytes. */
  number: Uint8Array;
}

export interface Tampered {
  lie: Lie;
  run: Run;
  /** Refused, or had no effect: the answer is still the true one. Anything else would be a bug. */
  outcome: "refused" | "harmless" | "fooled";
}

export function questionCall(question: Question): { fn: AbiFunction; call: Call } {
  const fn = parseFunction(question.function);
  if (question.args.length !== fn.inputs.length) throw new Error(`${fn.signature} takes ${fn.inputs.length} arguments`);
  const data = encodeCall(fn, question.args.map((arg, index) => parseValue(fn.inputs[index]!, arg)));
  if (!/^0x[0-9a-fA-F]{40}$/.test(question.contract)) throw new Error(`"${question.contract}" is not an Ethereum address`);
  return { fn, call: { from: new Uint8Array(20), to: fromHex(question.contract), data, gas: DEFAULT_GAS } };
}

export class Demo {
  readonly stellar: Stellar;
  readonly deployments: Deployments;
  /** When the data was recorded, or null if it is live. */
  readonly recordedAt: Date | null;
  /** One that was really sent when the demo was recorded. */
  readonly payment: Payment | null;
  readonly portholes: Record<NetworkName, Porthole>;
  readonly accounts: SafeAccounts;
  /** Accounts for Safes on Ethereum itself, not on its test network. */
  readonly mainnetAccounts: SafeAccounts;
  constructor(
    stellar: Stellar,
    deployments: Deployments,
    sources: Record<NetworkName, EthereumSource>,
    recording: DemoRecording | null = null,
  ) {
    this.stellar = stellar;
    this.deployments = deployments;
    this.recordedAt = recording && new Date(recording.recordedAt);
    this.payment = recording?.payment ?? null;
    const { mainnet, sepolia } = deployments.chains;
    this.portholes = {
      mainnet: new Porthole(stellar, sources.mainnet, mainnet),
      sepolia: new Porthole(stellar, sources.sepolia, sepolia),
    };
    this.accounts = new SafeAccounts(this.portholes.sepolia, sepolia.registry);
    this.mainnetAccounts = new SafeAccounts(this.portholes.mainnet, mainnet.registry);
  }

  /** Asks the network. `payer` gets free test coins when it first pays a fee. */
  static live(deployments: Deployments, payer: Keypair): Demo {
    return Demo.on(new LiveStellar({ ...deployments, payer }), deployments);
  }

  static on(stellar: Stellar, deployments: Deployments): Demo {
    const sources = { mainnet: new LiveEthereum(networks.mainnet), sepolia: new LiveEthereum(networks.sepolia) };
    return new Demo(stellar, deployments, sources);
  }

  /** Needs no network: Stellar's contract host runs here, on recorded data. */
  static recorded(engine: Invoker, json: Json): Demo {
    const { ethereum, ...rest } = json as unknown as DemoRecording;
    const recording = { ...rest, ethereum: fromJson<DemoRecording["ethereum"]>(ethereum as unknown as Json) };
    const sources = {
      mainnet: new RecordedEthereum(recording.ethereum.mainnet),
      sepolia: new RecordedEthereum(recording.ethereum.sepolia),
    };
    const stellar = new RecordedStellar(engine, recording.snapshot);
    return new Demo(stellar, recording.deployments, sources, recording);
  }

  get xlm(): string {
    return StellarAsset.native().contractId(this.stellar.passphrase);
  }

  async ask(question: Question = questions[0]!): Promise<Asked> {
    const { fn, call } = questionCall(question);
    const porthole = this.portholes[question.network];
    const reply = await porthole.ask(call);
    const { answer, run } = reply;
    if (!answer) throw new Refusal(run);
    const server = await porthole.source.serverAnswer(call, answer.block).catch(() => null);
    const agrees = server !== null && server.outcome === answer.outcome && equal(server.data, answer.data);
    const values = answer.outcome === "Returned" ? decodeResult(fn, answer.data) : [];
    return { question, fn, call, reply, answer, values, server, agrees };
  }

  /** Evidence with everything in it, so that there is something to change. */
  async wholeEvidence(question: Question): Promise<Honest> {
    const { call } = questionCall(question);
    const porthole = this.portholes[question.network];
    const { evidence } = await porthole.gather(call, { whole: true });
    const run = await porthole.askWith(call, evidence);
    if (!run.value) throw new Refusal(run);
    const truth = porthole.decode(run).data;
    const start = 32 * (question.display?.index ?? 0);
    return { call, evidence, truth, number: truth.slice(start, start + 32) };
  }

  async tell(lie: Lie, question: Question, { call, evidence, truth, number }: Honest): Promise<Tampered> {
    const porthole = this.portholes[question.network];
    const run = await porthole.askWith(call, lie.tell(evidence, number));
    if (run.failure) return { lie, run, outcome: "refused" };
    return { lie, run, outcome: equal(porthole.decode(run).data, truth) ? "harmless" : "fooled" };
  }

  get safe(): Uint8Array {
    return fromHex(demoSafe.address);
  }

  safeAccount(): Promise<string> {
    return this.accounts.address(this.safe);
  }

  /** In stroops. */
  async balance(address: string): Promise<bigint> {
    const args = [Address.fromString(address).toScVal()];
    const { value, failure } = await this.stellar.simulate({ contract: this.xlm, method: "balance", args });
    if (value?.type !== "scvI128") throw new Error(`no balance: ${failure?.detail}`);
    return (value.i128.hi << 64n) | value.i128.lo;
  }

  /** Sends some of the payer's free test coins. */
  async give(to: string, amount: bigint): Promise<Receipt> {
    if (!(this.stellar instanceof LiveStellar) || !this.stellar.payer) throw new Error("only a live demo has coins");
    const receipt = await this.stellar.send(transfer(this.xlm, this.stellar.payer.publicKey(), to, amount));
    if (receipt.failure) throw new Error(`the coins did not arrive: ${receipt.failure.detail}`);
    return receipt;
  }

  /** Prepares a payment by the Safe's account. `amount` is in stroops. */
  async propose(to: string, amount: bigint): Promise<Proposal> {
    const account = await this.safeAccount();
    return this.accounts.propose(this.safe, account, transfer(this.xlm, account, to, amount));
  }

  sign(proposal: Proposal, privateKey: string): Signature {
    return signWithKey(fromHex(privateKey), proposal.safeMessage);
  }
}

/** A refusal where an answer was expected. */
export class Refusal extends Error {
  readonly run: Run;

  constructor(run: Run) {
    super(run.failure ? `${run.failure.name}: ${run.failure.detail}` : "no answer");
    this.run = run;
  }
}
