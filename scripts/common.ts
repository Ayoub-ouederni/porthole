/** What the scripts share. */
import { readFile } from "node:fs/promises";
import { Address, Keypair, Operation, type xdr } from "@stellar/stellar-sdk";
import { testnet, type Deployments } from "../packages/kit/src/deployments.ts";
import { LiveStellar, type Receipt } from "../packages/kit/src/stellar.ts";

export const root = new URL("../", import.meta.url);
/** One XLM in stroops. */
export const XLM = 10_000_000n;

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function readDeployments(): Promise<Deployments> {
  return JSON.parse(await readFile(new URL("deployments.json", root), "utf8")) as Deployments;
}

/**
 * Stellar's test network with a new account that pays, which gets free coins when it first does.
 * An account sends one transaction after the other, so work in parallel needs one each.
 */
export function newStellar(): LiveStellar & { payer: Keypair } {
  const payer = Keypair.random();
  return Object.assign(new LiveStellar({ ...testnet, payer }), { payer });
}

export const transactionLink = ({ transaction }: Receipt) => `${testnet.explorer}/tx/${transaction}`;

/** Prints what was done. Throws if it failed. */
export function done(what: string, receipt: Receipt): Receipt {
  if (receipt.failure) throw new Error(`${what} failed: ${receipt.failure.name}\n${receipt.failure.detail}`);
  console.log(`${what.padEnd(36)} ${transactionLink(receipt)}  ${Number(receipt.fee) / 1e7} XLM`);
  return receipt;
}

export async function create(
  stellar: LiveStellar & { payer: Keypair },
  name: string,
  wasmHash: Uint8Array,
  constructorArgs: xdr.ScVal[],
): Promise<string> {
  const address = Address.fromString(stellar.payer.publicKey());
  const operation = Operation.createCustomContract({ address, wasmHash, constructorArgs });
  return Address.fromScVal(done(name, await stellar.perform(operation)).value!).toString();
}
