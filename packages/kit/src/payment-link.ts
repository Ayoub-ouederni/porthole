/**
 * A Safe as a link to the page, and maybe a payment that was prepared for it, so that every owner can
 * open the same one, sign it and pass it on. All of it stands after `#`, which browsers do not send
 * to any server.
 */
import { xdr } from "@stellar/stellar-sdk";
import { concat, fromHex, toHex } from "./bytes.ts";
import { Refusal } from "./errors.ts";
import type { Network } from "./networks.ts";

export interface SafeLink {
  network: Network["name"];
  /** 20 bytes. */
  safe: Uint8Array;
  payment?: SharedPayment;
}

export interface SharedPayment {
  /** What the owners approve, without their signatures. */
  entry: xdr.SorobanAuthorizationEntry;
  /** Those that were collected so far, 65 bytes each. */
  signatures: Uint8Array[];
}

const SIGNATURE = 65;

/** What comes after `#`. */
export function writeLink({ network, safe, payment }: SafeLink): string {
  const parts = new URLSearchParams({ safe: `${network}:${toHex(safe)}` });
  if (payment) parts.set("pay", payment.entry.toXdr("base64"));
  if (payment && payment.signatures.length > 0) parts.set("signed", toHex(concat(payment.signatures)));
  return parts.toString();
}

/** The Safe in an address, or null if there is none. */
export function readLink(fragment: string): SafeLink | null {
  const parts = new URLSearchParams(fragment.replace(/^#/, ""));
  const [name, pay, signed] = ["safe", "pay", "signed"].map((key) => parts.get(key));
  if (name == null && pay == null) return null;
  const [, network, safe] = /^(mainnet|sepolia):(0x[0-9a-fA-F]{40})$/.exec(name ?? "") ?? [];
  if (!network || !safe) throw new Refusal("BrokenLink");
  const link = { network: network as Network["name"], safe: fromHex(safe) };
  return pay == null ? link : { ...link, payment: readPayment(pay, signed ?? "0x") };
}

function readPayment(pay: string, signed: string): SharedPayment {
  try {
    const all = fromHex(signed);
    if (all.length % SIGNATURE !== 0) throw new Error("a signature is cut off");
    const cut = (_: unknown, index: number) => all.slice(index * SIGNATURE, (index + 1) * SIGNATURE);
    return {
      entry: xdr.SorobanAuthorizationEntry.fromXdr(pay, "base64"),
      signatures: Array.from({ length: all.length / SIGNATURE }, cut),
    };
  } catch {
    throw new Refusal("BrokenLink");
  }
}
