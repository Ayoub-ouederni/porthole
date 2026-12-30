/** Calling contracts on Stellar, live. `recorded.ts` does the same without a network. */
import {
  Account,
  Address,
  Keypair,
  Operation,
  rpc,
  type Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { contractErrors } from "./errors.ts";
import { entryXdr } from "./ledger.ts";
import type { Snapshot } from "./recorded.ts";

export interface Invocation {
  contract: string;
  method: string;
  args: xdr.ScVal[];
}

export interface ContractEvent {
  contract: string | null;
  topics: xdr.ScVal[];
  data: xdr.ScVal;
}

export interface Failure {
  /** The name of the contract's error, or what Stellar says went wrong. */
  name: string;
  code: number | null;
  /** The contract that refused. */
  contract: string | null;
  detail: string;
}

/** What a call did, or would do. */
export interface Run {
  value: xdr.ScVal | null;
  failure: Failure | null;
  events: ContractEvent[];
  /** Whose approval the call needs. Only filled if none was given. */
  auth: xdr.SorobanAuthorizationEntry[];
  instructions: number;
  /** Everything in the ledger that the call looked at. Empty if it failed. */
  footprint: xdr.LedgerKey[];
}

export interface Receipt extends Run {
  /** Null if Stellar refused the call before it cost anything. */
  transaction: string | null;
  ledger: number;
  /** In stroops, ten millionths of an XLM. */
  fee: bigint;
}

export interface LedgerTime {
  sequence: number;
  /** Unix time in seconds. */
  timestamp: bigint;
}

export interface LedgerEntry {
  data: xdr.LedgerEntryData;
  liveUntil: number | null;
}

/** The part of Stellar that the kit needs. */
export interface Stellar {
  readonly live: boolean;
  /** Whether there is somebody who pays for transactions. */
  readonly canSend: boolean;
  readonly passphrase: string;
  now(): Promise<LedgerTime>;
  entries(keys: xdr.LedgerKey[]): Promise<LedgerEntry[]>;
  /** Runs a call without changing anything. With `auth`, approvals are checked. */
  simulate(invocation: Invocation, auth?: xdr.SorobanAuthorizationEntry[]): Promise<Run>;
  send(invocation: Invocation, auth?: xdr.SorobanAuthorizationEntry[]): Promise<Receipt>;
  /** Does what the first `send` would have to wait for. */
  prepare(): Promise<void>;
  /** A copy of these entries as they are now, with which calls can be replayed. */
  copy(keys: xdr.LedgerKey[]): Promise<Snapshot>;
}

export function hostFunction({ contract, method, args }: Invocation): xdr.HostFunction {
  return xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(contract).toScAddress(),
      functionName: method,
      args,
    }),
  );
}

const callOperation = (invocation: Invocation, auth: xdr.SorobanAuthorizationEntry[] = []): xdr.Operation =>
  Operation.invokeHostFunction({ func: hostFunction(invocation), auth });

/** Contract events and Stellar's own messages, from the events of a run. */
export function contractEvents(events: xdr.DiagnosticEvent[]): ContractEvent[] {
  return events.map(({ event }) => ({
    contract: event.contractId ? Address.contract(event.contractId.toBytes()).toString() : null,
    topics: event.body.v0.topics,
    data: event.body.v0.data,
  }));
}

/** How Stellar writes an error: `Error(Contract, #105)` or `Error(Auth, ExistingValue)`. */
function errorText(error: xdr.ScError): string {
  if (error.type === "sceContract") return `Error(Contract, #${error.contractCode})`;
  const kind = error.type.slice(3);
  return `Error(${kind}, ${error.code.name.slice(4)})`;
}

/**
 * Finds the reason among everything a failed call left behind. An account that refuses makes the
 * whole call fail with Stellar's general "not authorized", so its own error comes first.
 */
export function failureOf(message: string, events: ContractEvent[]): Failure {
  const errors = events.flatMap(({ contract, topics }) => {
    const [kind, value] = topics;
    if (kind?.type !== "scvSymbol" || kind.sym.toString() !== "error" || value?.type !== "scvError") return [];
    return [{ contract, text: errorText(value.error) }];
  });
  const outer = /Error\(\w+, #?\w+\)/.exec(message)?.[0] ?? errors.at(-1)?.text;
  const own = errors.findLast(({ text }) => /#/.test(text) && (outer === text || !outer?.includes("#")));
  const text = own?.text ?? outer;
  const code = /#(\d+)/.exec(text ?? "")?.[1];
  let name = code === undefined ? (text?.replace(/^Error\(|\)$/g, "") ?? "Failed") : contractErrors[Number(code)];
  // Stellar's own way of saying that an approval was used before.
  if (text === "Error(Auth, ExistingValue)") name = "AlreadyUsed";
  return {
    name: name ?? `Error ${code}`,
    code: code === undefined ? null : Number(code),
    contract: own?.contract ?? null,
    detail: message,
  };
}

export interface LiveOptions {
  /** Tried in order. */
  rpcs: string[];
  passphrase: string;
  /** Pays the fees. Simulations need nobody. */
  payer?: Keypair;
  friendbot?: string;
}

/** A transaction may use this much more than its simulation did, since time goes on. */
const LEEWAY = { cpuInstructions: 3_000_000 };
const INCLUSION_FEE = "100000";
const POLLS = 45;
/** Stellar's limits for one transaction, and lifetimes in ledgers, on the test network. */
const LIMITS = { maxInstructions: 400_000_000, maxMemory: 41_943_040 };
const LIFETIMES = { baseReserve: 5_000_000, minTemporaryTtl: 720, minPersistentTtl: 120_960, maxTtl: 3_110_400 };

export class LiveStellar implements Stellar {
  readonly live = true;
  readonly canSend: boolean;
  readonly passphrase: string;
  readonly payer: Keypair | null;
  readonly #servers: rpc.Server[];
  readonly #friendbot: string | undefined;
  #queue: Promise<unknown> = Promise.resolve();

  constructor({ rpcs, passphrase, payer, friendbot }: LiveOptions) {
    this.passphrase = passphrase;
    this.payer = payer ?? null;
    this.canSend = this.payer !== null;
    this.#servers = rpcs.map((url) => new rpc.Server(url));
    this.#friendbot = friendbot;
  }

  async #ask<T>(question: (server: rpc.Server) => Promise<T>): Promise<T> {
    let failure: unknown;
    for (const server of this.#servers) {
      try {
        return await question(server);
      } catch (error) {
        failure = error;
      }
    }
    throw new Error(`Stellar does not answer: ${failure instanceof Error ? failure.message : String(failure)}`);
  }

  async now(): Promise<LedgerTime> {
    const { sequence, closeTime } = await this.#ask((server) => server.getLatestLedger());
    return { sequence, timestamp: BigInt(closeTime) };
  }

  async entries(keys: xdr.LedgerKey[]): Promise<LedgerEntry[]> {
    if (keys.length === 0) return [];
    const { entries } = await this.#ask((server) => server.getLedgerEntries(...keys));
    return entries.map(({ val, liveUntilLedgerSeq }) => ({ data: val, liveUntil: liveUntilLedgerSeq ?? null }));
  }

  async copy(keys: xdr.LedgerKey[]): Promise<Snapshot> {
    const names = new Set(keys.map((key) => key.toXdr("base64")));
    const { sequence, timestamp } = await this.now();
    const [entries, cpuCosts, memoryCosts] = await Promise.all([
      this.entries([...names].map((name) => xdr.LedgerKey.fromXdr(name, "base64"))),
      this.#costs(xdr.ConfigSettingId.configSettingContractCostParamsCpuInstructions),
      this.#costs(xdr.ConfigSettingId.configSettingContractCostParamsMemoryBytes),
    ]);
    return {
      passphrase: this.passphrase,
      ledger: { protocol: 30, sequence, timestamp: Number(timestamp), ...LIFETIMES },
      ...LIMITS,
      cpuCosts,
      memoryCosts,
      entries: entries.map(({ data, liveUntil }) => [entryXdr(data), liveUntil]),
    };
  }

  async #costs(configSettingId: xdr.ConfigSettingId): Promise<string> {
    const [entry] = await this.entries([xdr.LedgerKey.configSetting(new xdr.LedgerKeyConfigSetting({ configSettingId }))]);
    if (entry?.data.type !== "configSetting") throw new Error("Stellar does not tell its costs");
    return entry.data.configSetting.toXdr("base64");
  }

  #build(source: Account, operation: xdr.Operation, footprint?: xdr.SorobanTransactionData): Transaction {
    const builder = new TransactionBuilder(source, { fee: INCLUSION_FEE, networkPassphrase: this.passphrase })
      .addOperation(operation)
      .setTimeout(120);
    if (footprint) builder.setSorobanData(footprint);
    return builder.build();
  }

  async #simulate(transaction: Transaction, mode?: rpc.Api.SimulationAuthMode) {
    const response = await this.#ask((server) => server.simulateTransaction(transaction, LEEWAY, mode));
    const events = contractEvents(response.events);
    if (rpc.Api.isSimulationError(response)) {
      const failure = failureOf(response.error, events);
      const run: Run = { value: null, failure, events, auth: [], instructions: 0, footprint: [] };
      return { response, run };
    }
    const { resources } = response.transactionData.build();
    const run: Run = {
      value: response.result?.retval ?? null,
      failure: null,
      events,
      auth: response.result?.auth ?? [],
      instructions: resources.instructions - LEEWAY.cpuInstructions,
      footprint: [...resources.footprint.readOnly, ...resources.footprint.readWrite],
    };
    return { response, run };
  }

  async simulate(invocation: Invocation, auth?: xdr.SorobanAuthorizationEntry[]): Promise<Run> {
    // The source of a simulation need not exist.
    const source = new Account((this.payer ?? Keypair.random()).publicKey(), "0");
    const transaction = this.#build(source, callOperation(invocation, auth));
    return (await this.#simulate(transaction, auth ? "enforce" : "record")).run;
  }

  send(invocation: Invocation, auth?: xdr.SorobanAuthorizationEntry[]): Promise<Receipt> {
    return this.perform(callOperation(invocation, auth), { mode: auth ? "enforce" : "record" });
  }

  async prepare(): Promise<void> {
    await this.#inTurn(() => this.#payerAccount());
  }

  /** Simulates an operation to learn what it costs, then sends it. */
  perform(
    operation: xdr.Operation,
    { mode, footprint }: { mode?: rpc.Api.SimulationAuthMode; footprint?: xdr.SorobanTransactionData } = {},
  ): Promise<Receipt> {
    return this.#inTurn(async () => {
      const transaction = this.#build(await this.#payerAccount(), operation, footprint);
      const { response, run } = await this.#simulate(transaction, mode);
      if (rpc.Api.isSimulationError(response)) {
        return { ...run, transaction: null, ledger: response.latestLedger, fee: 0n };
      }
      const assembled = rpc.assembleTransaction(transaction, response).build();
      const { instructions, footprint: read } = run;
      return { ...(await this.submit(assembled)), instructions, footprint: read };
    });
  }

  /** What a successful call costs, for `sendAnyway`. */
  async cost(invocation: Invocation, auth?: xdr.SorobanAuthorizationEntry[]): Promise<xdr.SorobanTransactionData> {
    const source = new Account(Keypair.random().publicKey(), "0");
    const transaction = this.#build(source, callOperation(invocation, auth));
    const { response } = await this.#simulate(transaction, auth ? "enforce" : "record");
    if (rpc.Api.isSimulationError(response)) throw new Error(`the call would fail: ${response.error}`);
    const { resources, resourceFee, ext } = response.transactionData.build();
    // Whoever uses this sends something else, which may be longer and take longer.
    const instructions = Math.min(400_000_000, Math.ceil(resources.instructions * 1.5));
    return new xdr.SorobanTransactionData({
      resources: new xdr.SorobanResources({ ...resources, instructions }),
      resourceFee: resourceFee * 3n,
      ext,
    });
  }

  /**
   * Sends a call without trying it first, at the price of one that would have succeeded. Good for
   * showing that the network refuses what a simulation refuses.
   */
  sendAnyway(
    price: xdr.SorobanTransactionData,
    invocation: Invocation,
    auth?: xdr.SorobanAuthorizationEntry[],
  ): Promise<Receipt> {
    return this.#inTurn(async () => {
      const source = await this.#payerAccount();
      const fee = String(BigInt(INCLUSION_FEE) + price.resourceFee);
      const transaction = new TransactionBuilder(source, { fee, networkPassphrase: this.passphrase })
        .addOperation(callOperation(invocation, auth))
        .setSorobanData(price)
        .setTimeout(120)
        .build();
      return this.submit(transaction);
    });
  }

  /** One at a time, because every transaction of an account has the next number. */
  #inTurn<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task);
    this.#queue = result.catch(() => {});
    return result;
  }

  /** Signs, sends and waits. The transaction may fail; then the receipt says why. */
  async submit(transaction: Transaction): Promise<Receipt> {
    if (!this.payer) throw new Error("sending needs an account that pays the fee");
    transaction.sign(this.payer);
    const sent = await this.#ask((server) => server.sendTransaction(transaction));
    if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
      throw new Error(`Stellar did not take the transaction: ${sent.errorResult?.result.type ?? sent.status}`);
    }
    const result = await this.#ask((server) => server.pollTransaction(sent.hash, { attempts: POLLS }));
    if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      throw new Error(`transaction ${sent.hash} is not in a ledger yet`);
    }
    const events = contractEvents(result.diagnosticEventsXdr ?? []);
    const succeeded = result.status === rpc.Api.GetTransactionStatus.SUCCESS;
    return {
      value: succeeded ? (result.returnValue ?? null) : null,
      failure: succeeded ? null : failureOf(result.resultXdr.result.type, events),
      events,
      auth: [],
      instructions: 0,
      footprint: [],
      transaction: sent.hash,
      ledger: result.ledger,
      fee: result.resultXdr.feeCharged,
    };
  }

  /** The payer's account. On the test network it is created with free coins if necessary. */
  async #payerAccount(): Promise<Account> {
    if (!this.payer) throw new Error("sending needs an account that pays the fee");
    const address = this.payer.publicKey();
    let number = await this.#sequence(this.payer);
    if (number === null) {
      await this.fund(address);
      number = await this.#sequence(this.payer);
    }
    if (number === null) throw new Error(`the account ${address} does not exist`);
    return new Account(address, String(number));
  }

  /** The number of the account's last transaction, or null if there is no account. */
  async #sequence(owner: Keypair): Promise<bigint | null> {
    const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: owner.xdrAccountId() }));
    const [entry] = await this.entries([key]);
    return entry?.data.type === "account" ? entry.data.account.seqNum : null;
  }

  /** Asks the test network's Friendbot for 10,000 free XLM. */
  async fund(address: string): Promise<void> {
    if (!this.#friendbot) throw new Error("only the test network gives coins away");
    const response = await fetch(`${this.#friendbot}?addr=${encodeURIComponent(address)}`);
    if (!response.ok) throw new Error(`Friendbot answered ${response.status}`);
  }
}
