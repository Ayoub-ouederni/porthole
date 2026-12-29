/**
 * The types of `types.ts` as Soroban values, the way the Rust SDK lays out `#[contracttype]`:
 * a struct is a map from field names to values with its keys sorted, an enum with numbered
 * variants is a `u32`, `Option::None` is void. Decoding is strict: a value of another shape,
 * a missing or extra field or a byte string of the wrong length throws.
 */
import { xdr } from "@stellar/stellar-sdk";
import {
  ethereumErrors,
  portholeErrors,
  type AbsentKey,
  type Answer,
  type BeaconHeader,
  type Block,
  type Call,
  type Checkpoint,
  type Committee,
  type CommitteeProof,
  type Config,
  type EthereumError,
  type ExecutionProof,
  type Fork,
  type Missing,
  type Outcome,
  type PortholeError,
  type Proof,
  type Rules,
  type Update,
} from "./types.ts";

export interface Codec<T> {
  encode(value: T): xdr.ScVal;
  decode(value: xdr.ScVal): T;
}

function expect<K extends xdr.ScVal["type"]>(value: xdr.ScVal, type: K): Extract<xdr.ScVal, { type: K }> {
  if (value.type !== type) throw new Error(`expected ${type}, got ${value.type}`);
  return value as Extract<xdr.ScVal, { type: K }>;
}

const MAX_U64 = (1n << 64n) - 1n;

function checkU64(value: bigint): bigint {
  if (value < 0n || value > MAX_U64) throw new Error(`${value} is not a u64`);
  return value;
}

export const u32: Codec<number> = {
  encode: (value) => {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) throw new Error(`${value} is not a u32`);
    return xdr.ScVal.scvU32(value);
  },
  decode: (value) => expect(value, "scvU32").u32,
};

export const u64: Codec<bigint> = {
  encode: (value) => xdr.ScVal.scvU64(checkU64(value)),
  decode: (value) => expect(value, "scvU64").u64,
};

export const u128: Codec<bigint> = {
  encode: (value) => {
    if (value < 0n || value >> 128n !== 0n) throw new Error(`${value} is not a u128`);
    return xdr.ScVal.scvU128(new xdr.Uint128Parts({ hi: value >> 64n, lo: value & MAX_U64 }));
  },
  decode: (value) => {
    const { hi, lo } = expect(value, "scvU128").u128;
    return (hi << 64n) | lo;
  },
};

export const bytes: Codec<Uint8Array> = {
  encode: (value) => xdr.ScVal.scvBytes(value),
  decode: (value) => expect(value, "scvBytes").bytes.toBytes(),
};

export function bytesN(length: number): Codec<Uint8Array> {
  const check = (value: Uint8Array) => {
    if (value.length !== length) throw new Error(`expected ${length} bytes, got ${value.length}`);
    return value;
  };
  return { encode: (value) => bytes.encode(check(value)), decode: (value) => check(bytes.decode(value)) };
}

export function vec<T>(element: Codec<T>): Codec<T[]> {
  return {
    encode: (values) => xdr.ScVal.scvVec(values.map((value) => element.encode(value))),
    decode: (value) => (expect(value, "scvVec").vec ?? []).map((item) => element.decode(item)),
  };
}

export function option<T>(inner: Codec<T>): Codec<T | null> {
  return {
    encode: (value) => (value === null ? xdr.ScVal.scvVoid() : inner.encode(value)),
    decode: (value) => (value.type === "scvVoid" ? null : inner.decode(value)),
  };
}

/** A list of at most one, which Rust uses where the SDK cannot convert an optional struct. */
export function atMostOne<T>(inner: Codec<T>): Codec<T | null> {
  const list = vec(inner);
  return {
    encode: (value) => list.encode(value === null ? [] : [value]),
    decode: (value) => {
      const items = list.decode(value);
      if (items.length > 1) throw new Error(`expected at most one item, got ${items.length}`);
      return items[0] ?? null;
    },
  };
}

/** An enum whose variants are numbered from 0 in this order. */
export function numbered<T extends string>(names: readonly T[]): Codec<T> {
  return {
    encode: (name) => {
      const index = names.indexOf(name);
      if (index < 0) throw new Error(`unknown variant ${name}`);
      return xdr.ScVal.scvU32(index);
    },
    decode: (value) => {
      const name = names[expect(value, "scvU32").u32];
      if (name === undefined) throw new Error("unknown variant");
      return name;
    },
  };
}

const snakeCase = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

type Fields<T> = { [K in keyof T]: Codec<T[K]> };

export function struct<T extends object>(fields: Fields<T>): Codec<T> {
  const entries = (Object.entries(fields) as [keyof T & string, Codec<unknown>][])
    .map(([name, codec]) => ({ name, symbol: snakeCase(name), codec }))
    .sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  return {
    encode: (value) =>
      xdr.ScVal.scvMap(
        entries.map(
          ({ name, symbol, codec }) =>
            new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(symbol), val: codec.encode(value[name]) }),
        ),
      ),
    decode: (value) => {
      const map = expect(value, "scvMap").map ?? [];
      if (map.length !== entries.length) throw new Error(`expected ${entries.length} fields, got ${map.length}`);
      const out: Record<string, unknown> = {};
      map.forEach((entry, index) => {
        const { name, symbol, codec } = entries[index]!;
        const key = expect(entry.key, "scvSymbol").sym.toString();
        if (key !== symbol) throw new Error(`expected field ${symbol}, got ${key}`);
        out[name] = codec.decode(entry.val);
      });
      return out as T;
    },
  };
}

const hash = bytesN(32);

export const fork = struct<Fork>({
  version: bytesN(4),
  finalizedRoot: u32,
  currentCommittee: u32,
  nextCommittee: u32,
  blockHash: u32,
});

export const config = struct<Config>({
  chainId: u64,
  genesisTime: u64,
  genesisValidatorsRoot: hash,
  forks: vec(fork),
  maxAge: u64,
});

export const beaconHeader = struct<BeaconHeader>({
  slot: u64,
  proposerIndex: u64,
  parentRoot: hash,
  stateRoot: hash,
  bodyRoot: hash,
});

export const executionProof = struct<ExecutionProof>({ header: bytes, branch: bytes, fork: u32 });
export const committee = struct<Committee>({ keysRoot: hash, aggregate: bytesN(96) });
export const committeeProof = struct<CommitteeProof>({ committee, branch: bytes });
export const absentKey = struct<AbsentKey>({ key: bytesN(96), branch: bytesN(288) });

export const checkpoint = struct<Checkpoint>({
  header: beaconHeader,
  execution: executionProof,
  committee: committeeProof,
});

export const update = struct<Update>({
  attested: beaconHeader,
  attestedFork: u32,
  finalized: beaconHeader,
  finalityBranch: bytes,
  execution: executionProof,
  participation: bytesN(64),
  absent: vec(absentKey),
  signature: bytesN(192),
  signatureSlot: u64,
  signatureFork: u32,
  nextCommittee: atMostOne(committeeProof),
});

export const rules = numbered<Rules>(["Osaka", "Amsterdam"]);

export const block = struct<Block>({
  number: u64,
  hash,
  stateRoot: hash,
  timestamp: u64,
  feeRecipient: bytesN(20),
  gasLimit: u64,
  baseFee: u128,
  prevRandao: hash,
  rules,
  slotNumber: u64,
  beaconSlot: u64,
  signers: u32,
});

export const call = struct<Call>({ from: bytesN(20), to: bytesN(20), data: bytes, gas: u64 });
export const proof = struct<Proof>({ nodes: vec(bytes), codes: vec(bytes), storedCodes: vec(hash) });
export const outcome = numbered<Outcome>(["Returned", "Reverted", "Halted"]);

export const answer = struct<Answer>({
  outcome,
  data: bytes,
  block: u64,
  timestamp: u64,
  gasUsed: u64,
});

/**
 * `Missing` as an event: the topics `missing` and the account, the rest as a map. The SDK leaves
 * a field that is `None` out of an event's map, where a struct would hold void.
 */
export const missing = {
  encode(value: Missing): { topics: xdr.ScVal[]; data: xdr.ScVal } {
    const entry = (key: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
    const fields = [entry("hash", hash.encode(value.hash))];
    if (value.slot !== null) fields.push(entry("slot", hash.encode(value.slot)));
    return { topics: [xdr.ScVal.scvSymbol("missing"), bytesN(20).encode(value.account)], data: xdr.ScVal.scvMap(fields) };
  },
  decode(topics: xdr.ScVal[], data: xdr.ScVal): Missing {
    if (topics.length !== 2 || expect(topics[0]!, "scvSymbol").sym.toString() !== "missing") {
      throw new Error("not a Missing event");
    }
    const fields = new Map((expect(data, "scvMap").map ?? []).map((entry) => [expect(entry.key, "scvSymbol").sym.toString(), entry.val]));
    const known = fields.size === (fields.has("slot") ? 2 : 1) && fields.has("hash");
    if (!known) throw new Error("unexpected fields in a Missing event");
    const slot = fields.get("slot");
    return { account: bytesN(20).decode(topics[1]!), slot: slot ? hash.decode(slot) : null, hash: hash.decode(fields.get("hash")!) };
  },
};

function errorCodec<T extends string>(names: Record<number, T>): Codec<T> {
  return {
    encode: (name) => {
      const code = Object.entries(names).find(([, value]) => value === name)?.[0];
      if (code === undefined) throw new Error(`unknown error ${name}`);
      return xdr.ScVal.scvError(xdr.ScError.sceContract(Number(code)));
    },
    decode: (value) => {
      const error = expect(value, "scvError").error;
      if (error.type !== "sceContract") throw new Error(`not a contract error: ${error.type}`);
      const name = names[error.contractCode];
      if (name === undefined) throw new Error(`unknown error code ${error.contractCode}`);
      return name;
    },
  };
}

export const ethereumError = errorCodec<EthereumError>(ethereumErrors);
export const portholeError = errorCodec<PortholeError>(portholeErrors);
