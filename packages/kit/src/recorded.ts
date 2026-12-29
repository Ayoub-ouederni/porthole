/**
 * Stellar without a network. The contracts are the deployed ones and Stellar's own contract host
 * runs them, but on ledger entries that were recorded, at the time they were recorded. What a
 * call changes stays changed until the page is closed, so a payment can be tried twice.
 */
import { hash, Keypair, xdr } from "@stellar/stellar-sdk";
import { toHex } from "./bytes.ts";
import type { EngineLedger, EngineRequest, EngineResponse } from "./engine.ts";
import {
  contractEvents,
  failureOf,
  hostFunction,
  type Invocation,
  type LedgerEntry,
  type LedgerTime,
  type Receipt,
  type Run,
  type Stellar,
} from "./stellar.ts";

export interface Snapshot {
  passphrase: string;
  ledger: Omit<EngineLedger, "networkId">;
  maxInstructions: number;
  maxMemory: number;
  cpuCosts: string;
  memoryCosts: string;
  /** `LedgerEntry` XDR in base64, and the ledger until which the entry lives. */
  entries: [string, number | null][];
}

/** The engine itself, or something that passes requests on to one in another thread. */
export interface Invoker {
  invoke(request: EngineRequest): EngineResponse | Promise<EngineResponse>;
}

export class RecordedStellar implements Stellar {
  readonly live = false;
  readonly passphrase: string;
  readonly #engine: Invoker;
  readonly #snapshot: Snapshot;
  readonly #entries = new Map<string, [string, number | null]>();

  constructor(engine: Invoker, snapshot: Snapshot) {
    this.#engine = engine;
    this.#snapshot = snapshot;
    this.passphrase = snapshot.passphrase;
    for (const entry of snapshot.entries) this.#entries.set(keyOf(entry[0]), entry);
  }

  async now(): Promise<LedgerTime> {
    const { sequence, timestamp } = this.#snapshot.ledger;
    return { sequence, timestamp: BigInt(timestamp) };
  }

  async entries(keys: xdr.LedgerKey[]): Promise<LedgerEntry[]> {
    return keys.flatMap((key) => {
      const found = this.#entries.get(key.toXdr("base64"));
      return found ? [{ data: xdr.LedgerEntry.fromXdr(found[0], "base64").data, liveUntil: found[1] }] : [];
    });
  }

  async simulate(invocation: Invocation, auth?: xdr.SorobanAuthorizationEntry[]): Promise<Run> {
    return (await this.#run(invocation, auth)).run;
  }

  async send(invocation: Invocation, auth?: xdr.SorobanAuthorizationEntry[]): Promise<Receipt> {
    const { run, response } = await this.#run(invocation, auth);
    if (!run.failure) {
      for (const { key, entry, liveUntil, readOnly } of response.changes) {
        const before = this.#entries.get(key);
        if (entry) this.#entries.set(key, [entry, liveUntil ?? before?.[1] ?? null]);
        else if (readOnly && before) this.#entries.set(key, [before[0], liveUntil ?? before[1]]);
        else if (!readOnly && liveUntil === null) this.#entries.delete(key);
      }
    }
    return { ...run, transaction: null, ledger: this.#snapshot.ledger.sequence, fee: 0n };
  }

  async prepare(): Promise<void> {}

  async #run(
    invocation: Invocation,
    auth?: xdr.SorobanAuthorizationEntry[],
  ): Promise<{ run: Run; response: EngineResponse }> {
    const { passphrase, ledger, entries: _, ...settings } = this.#snapshot;
    const response = await this.#engine.invoke({
      ...settings,
      ledger: { ...ledger, networkId: toHex(hash(new TextEncoder().encode(passphrase))).slice(2) },
      entries: [...this.#entries.values()],
      hostFunction: hostFunction(invocation).toXdr("base64"),
      source: Keypair.random().xdrAccountId().toXdr("base64"),
      ...(auth ? { auth: auth.map((entry) => entry.toXdr("base64")) } : {}),
    });
    const events = contractEvents(response.events.map((event) => xdr.DiagnosticEvent.fromXdr(event, "base64")));
    const run: Run = {
      value: response.result ? xdr.ScVal.fromXdr(response.result, "base64") : null,
      failure: response.error === null ? null : failureOf(response.error, events),
      events,
      auth: auth ? [] : response.auth.map((entry) => withFreshNonce(xdr.SorobanAuthorizationEntry.fromXdr(entry, "base64"))),
      instructions: response.instructions,
      footprint: response.footprint.map((key) => xdr.LedgerKey.fromXdr(key, "base64")),
    };
    return { run, response };
  }
}

function keyOf(entry: string): string {
  return ledgerKey(xdr.LedgerEntry.fromXdr(entry, "base64").data).toXdr("base64");
}

/** The key under which Stellar keeps an entry of the kinds that contracts use. */
export function ledgerKey(data: xdr.LedgerEntryData): xdr.LedgerKey {
  switch (data.type) {
    case "contractData": {
      const { contract, key, durability } = data.contractData;
      return xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({ contract, key, durability }));
    }
    case "contractCode":
      return xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: data.contractCode.hash }));
    case "account":
      return xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: data.account.accountId }));
    case "trustline": {
      const { accountId, asset } = data.trustLine;
      return xdr.LedgerKey.trustline(new xdr.LedgerKeyTrustLine({ accountId, asset }));
    }
    default:
      throw new Error(`contracts do not use entries of type ${data.type}`);
  }
}

/** The engine has no randomness, so it would propose the same number every time. */
function withFreshNonce(entry: xdr.SorobanAuthorizationEntry): xdr.SorobanAuthorizationEntry {
  const nonce = new DataView(crypto.getRandomValues(new Uint8Array(8)).buffer).getBigInt64(0);
  const { credentials, rootInvocation } = entry;
  const fresh = (address: xdr.SorobanAddressCredentials) => new xdr.SorobanAddressCredentials({ ...address, nonce });
  switch (credentials.type) {
    case "sorobanCredentialsAddress":
      return new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(fresh(credentials.address)),
        rootInvocation,
      });
    case "sorobanCredentialsAddressV2":
      return new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(fresh(credentials.addressV2)),
        rootInvocation,
      });
    default:
      return entry;
  }
}
