/**
 * The formats of `crates/types` in TypeScript. Byte strings are `Uint8Array`, integers of 64 bits
 * and more are `bigint`, 32-bit integers are `number`. `scval.ts` converts them to and from
 * Soroban values; `vectors/format.json` holds the bytes both languages must agree on.
 */

export interface Fork {
  /** 4 bytes. */
  version: Uint8Array;
  finalizedRoot: number;
  currentCommittee: number;
  nextCommittee: number;
  blockHash: number;
}

export interface Config {
  chainId: bigint;
  genesisTime: bigint;
  /** 32 bytes. */
  genesisValidatorsRoot: Uint8Array;
  forks: Fork[];
  maxAge: bigint;
}

export interface BeaconHeader {
  slot: bigint;
  proposerIndex: bigint;
  parentRoot: Uint8Array;
  stateRoot: Uint8Array;
  bodyRoot: Uint8Array;
}

export interface ExecutionProof {
  /** RLP of the execution block header. */
  header: Uint8Array;
  /** Sibling hashes, deepest first. */
  branch: Uint8Array;
  fork: number;
}

export interface Committee {
  /** 32 bytes. */
  keysRoot: Uint8Array;
  /** 96 bytes, uncompressed. */
  aggregate: Uint8Array;
}

export interface CommitteeProof {
  committee: Committee;
  branch: Uint8Array;
}

export interface AbsentKey {
  /** 96 bytes, uncompressed. */
  key: Uint8Array;
  /** 288 bytes. */
  branch: Uint8Array;
}

export interface Checkpoint {
  header: BeaconHeader;
  execution: ExecutionProof;
  committee: CommitteeProof;
}

export interface Update {
  attested: BeaconHeader;
  attestedFork: number;
  finalized: BeaconHeader;
  finalityBranch: Uint8Array;
  execution: ExecutionProof;
  /** 64 bytes, one bit per member, least significant first. */
  participation: Uint8Array;
  absent: AbsentKey[];
  /** 192 bytes, uncompressed. */
  signature: Uint8Array;
  signatureSlot: bigint;
  signatureFork: number;
  /** A list of at most one in Rust. */
  nextCommittee: CommitteeProof | null;
}

export type Rules = "Osaka" | "Amsterdam";

export interface Block {
  number: bigint;
  hash: Uint8Array;
  stateRoot: Uint8Array;
  timestamp: bigint;
  /** 20 bytes. */
  feeRecipient: Uint8Array;
  gasLimit: bigint;
  baseFee: bigint;
  prevRandao: Uint8Array;
  rules: Rules;
  slotNumber: bigint;
  beaconSlot: bigint;
  signers: number;
}

export interface Call {
  /** 20 bytes. */
  from: Uint8Array;
  to: Uint8Array;
  data: Uint8Array;
  gas: bigint;
}

export interface Proof {
  nodes: Uint8Array[];
  codes: Uint8Array[];
  /** 32 bytes each. */
  storedCodes: Uint8Array[];
}

export type Outcome = "Returned" | "Reverted" | "Halted";

export interface Answer {
  outcome: Outcome;
  data: Uint8Array;
  block: bigint;
  timestamp: bigint;
  gasUsed: bigint;
}

/** The event published before `AccountNotProven`, `StorageNotProven` and `CodeNotProven`. */
export interface Missing {
  account: Uint8Array;
  slot: Uint8Array | null;
  hash: Uint8Array;
}

export const ethereumErrors = {
  1: "InvalidConfig",
  2: "ClientExpired",
  3: "SlotsOutOfOrder",
  4: "WrongFork",
  5: "UnknownCommittee",
  6: "NotEnoughSigners",
  7: "BadSignature",
  8: "BadAbsentKey",
  9: "BadFinalityProof",
  10: "BadCommitteeProof",
  11: "BadExecutionProof",
  12: "CommitteeNotFinal",
  13: "UnknownRules",
} as const;

export const portholeErrors = {
  101: "UnknownBlock",
  102: "StateTooOld",
  103: "WrongStateRoot",
  104: "AccountNotProven",
  105: "StorageNotProven",
  106: "CodeNotProven",
  107: "MalformedNode",
  108: "CodeNotStored",
  109: "UnsupportedInstruction",
  110: "UnsupportedPrecompile",
  111: "TooMuchMemory",
} as const;

export type EthereumError = (typeof ethereumErrors)[keyof typeof ethereumErrors];
export type PortholeError = (typeof portholeErrors)[keyof typeof portholeErrors];
