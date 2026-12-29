/**
 * A real Safe that removed one of its owners, recorded by `scripts/record-removal.ts`: what
 * Porthole said about an old signature of that owner before, and what it said after.
 */
import { fromJson, type Json } from "./json.ts";
import { Porthole, type Evidence, type PortholeAddresses } from "./porthole.ts";
import { RecordedStellar, type Invoker, type Snapshot } from "./recorded.ts";
import { RecordedEthereum } from "./source.ts";
import type { Run } from "./stellar.ts";
import type { Answer, Call } from "./types.ts";

/** The answers were read from blocks that were at most this old. */
export const REMOVAL_MAX_AGE = 60n * 60n;
/** With this text the Safe refuses a signature of somebody who is not an owner. */
export const INVALID_OWNER = "GS026";

export interface Witness {
  answer: Answer;
  signers: number;
  /** The transaction on Stellar that gave this answer. */
  transaction: string;
  evidence: Evidence;
  snapshot: Snapshot;
}

export interface Removal {
  safe: string;
  owner: string;
  /** Where Ethereum removed the owner. */
  block: bigint;
  transaction: string;
  /** The old transaction of the Safe that the owner had signed. */
  safeTxHash: string;
  executed: string | null;
  call: Call;
  addresses: PortholeAddresses;
  before: Witness;
  after: Witness;
}

/** `removal.json`. Snapshots stay as they are, because their numbers are not hex or decimal strings. */
export function readRemoval(json: Json): Removal {
  const { before, after, safe, owner, transaction, safeTxHash, executed, addresses, ...rest } = json as never as Removal;
  const witness = ({ snapshot, transaction, ...rest }: Witness): Witness => ({
    ...fromJson<Omit<Witness, "snapshot" | "transaction">>(rest as never),
    snapshot,
    transaction,
  });
  return {
    ...fromJson<Pick<Removal, "block" | "call">>(rest as never),
    ...{ safe, owner, transaction, safeTxHash, executed, addresses },
    before: witness(before),
    after: witness(after),
  };
}

/** Asks the recorded contracts again. */
export function replay(engine: Invoker, { call, addresses }: Removal, { evidence, snapshot }: Witness): Promise<Run> {
  const nothingElse = new RecordedEthereum({ updates: [], calls: [] });
  const porthole = new Porthole(new RecordedStellar(engine, snapshot), nothingElse, addresses);
  return porthole.askWith(call, evidence, REMOVAL_MAX_AGE);
}
