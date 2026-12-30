/**
 * A prepared payment as a link, so that every owner of a Safe can open the same one on the page, sign
 * it and pass it on. All of it stands after `#`, which browsers do not send to any server.
 */
import { xdr } from "@stellar/stellar-sdk";
import { concat, fromHex, toHex } from "./bytes.ts";
import { Refusal } from "./errors.ts";
import type { Network } from "./networks.ts";

export interface SharedPayment {
  network: Network["name"];
  /** 20 bytes. */
  safe: Uint8Array;
  /** What the owners approve, without their signatures. */
  entry: xdr.SorobanAuthorizationEntry;
  /** Those that were collected so far, 65 bytes each. */
  signatures: Uint8Array[];
}

const SIGNATURE = 65;

/** What comes after `#`. */
export function writePayment({ network, safe, entry, signatures }: SharedPayment): string {
  const parts = new URLSearchParams({ safe: `${network}:${toHex(safe)}`, pay: entry.toXdr("base64") });
  if (signatures.length > 0) parts.set("signed", toHex(concat(signatures)));
  return parts.toString();
}

/** The payment in an address, or null if there is none. */
export function readPayment(fragment: string): SharedPayment | null {
  const parts = new URLSearchParams(fragment.replace(/^#/, ""));
  const pay = parts.get("pay");
  if (pay === null) return null;
  const [, network, safe] = /^(mainnet|sepolia):(0x[0-9a-fA-F]{40})$/.exec(parts.get("safe") ?? "") ?? [];
  try {
    const signed = fromHex(parts.get("signed") ?? "0x");
    if (signed.length % SIGNATURE !== 0) throw new Error("a signature is cut off");
    return {
      network: network as Network["name"],
      safe: fromHex(safe!),
      entry: xdr.SorobanAuthorizationEntry.fromXdr(pay, "base64"),
      signatures: Array.from({ length: signed.length / SIGNATURE }, (_, index) =>
        signed.slice(index * SIGNATURE, (index + 1) * SIGNATURE),
      ),
    };
  } catch {
    throw new Refusal("BrokenLink");
  }
}
