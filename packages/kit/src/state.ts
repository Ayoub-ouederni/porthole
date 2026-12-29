/**
 * What a call reads on Ethereum, gathered from public nodes at one block: trie nodes and codes.
 * The contract checks every byte, so the nodes are not trusted. The checks here only make the kit
 * move on to the next node early when one answers for another block.
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import { equal, fixedHex, fromHex, toHex } from "./bytes.ts";
import { firstAnswer, rpcCall, rpcRequest, type RpcError } from "./beacon/http.ts";
import type { Network } from "./networks.ts";
import type { Call, Missing, Outcome, Proof } from "./types.ts";

/** The block whose state a proof is about. */
export interface StateBlock {
  number: bigint;
  stateRoot: Uint8Array;
}

/** What a node says a call returns, for comparison. Porthole never uses it. */
export interface ServerAnswer {
  outcome: Outcome;
  data: Uint8Array;
}

/** Says which of these code hashes are saved in the Porthole contract. */
export type StoredCodes = (hashes: Uint8Array[]) => Promise<Uint8Array[]>;

interface RpcProof {
  accountProof: string[];
  codeHash: string;
  storageHash: string;
  storageProof: { key: string; proof: string[] }[];
}

/** Keccak-256 of nothing: the code hash of accounts without code. */
const NO_CODE = keccak_256(new Uint8Array());

const quantity = (value: bigint) => `0x${value.toString(16)}`;

const callObject = (call: Call) => ({
  from: toHex(call.from),
  to: toHex(call.to),
  data: toHex(call.data),
  gas: quantity(call.gas),
});

/** Collects a proof. Items are kept by content, so nothing is ever in it twice. */
export class ProofBuilder {
  readonly #network: Network;
  readonly #block: StateBlock;
  readonly #stored: StoredCodes;
  readonly #nodes = new Map<string, Uint8Array>();
  readonly #codes = new Map<string, Uint8Array>();
  readonly #storedCodes = new Map<string, Uint8Array>();

  constructor(network: Network, block: StateBlock, stored: StoredCodes) {
    this.#network = network;
    this.#block = block;
    this.#stored = stored;
  }

  /** Everything `call` reads, as far as a node can tell in advance. */
  async addCall(call: Call): Promise<void> {
    const list = await rpcCall<{ accessList: { address: string; storageKeys: string[] }[] }>(
      this.#network.executionRpcs,
      "eth_createAccessList",
      [callObject(call), quantity(this.#block.number)],
    );
    const accounts = new Map<string, Set<string>>([[toHex(call.to), new Set()]]);
    for (const { address, storageKeys } of list.accessList) {
      const name = address.toLowerCase();
      const slots = accounts.get(name) ?? new Set();
      for (const key of storageKeys) slots.add(key);
      accounts.set(name, slots);
    }
    const hashes = await Promise.all(
      [...accounts].map(async ([address, slots]) => [address, await this.addAccount(address, [...slots])] as const),
    );
    await this.#addCodes(hashes.filter(([, hash]) => !equal(hash, NO_CODE)));
  }

  /** What the contract said is missing. */
  async addMissing({ account, slot, hash }: Missing): Promise<void> {
    const address = toHex(account);
    const before = this.#nodes.size;
    const codeHash = await this.addAccount(address, slot ? [toHex(slot)] : []);
    if (equal(codeHash, hash)) return this.#addCodes([[address, codeHash]]);
    if (this.#nodes.size === before) throw new Error(`no node has the data with hash ${toHex(hash)}`);
  }

  proof(): Proof {
    return {
      nodes: [...this.#nodes.values()],
      codes: [...this.#codes.values()],
      storedCodes: [...this.#storedCodes.values()],
    };
  }

  /** Adds the path to an account and to some of its slots. Returns the account's code hash. */
  async addAccount(address: string, slots: string[]): Promise<Uint8Array> {
    const proof = await rpcCall<RpcProof>(
      this.#network.executionRpcs,
      "eth_getProof",
      [address, slots, quantity(this.#block.number)],
      (proof) => {
        expectRoot(proof.accountProof, this.#block.stateRoot);
        if (proof.storageProof.length !== slots.length) throw new Error("the proof lacks slots");
        for (const { proof: path } of proof.storageProof) {
          if (path.length > 0) expectRoot(path, fixedHex(proof.storageHash, 32));
        }
      },
    );
    for (const path of [proof.accountProof, ...proof.storageProof.map((slot) => slot.proof)]) {
      for (const node of path) this.#nodes.set(node, fromHex(node));
    }
    const hash = fixedHex(proof.codeHash, 32);
    // Some nodes write zeros for an account that does not exist.
    return hash.every((byte) => byte === 0) ? NO_CODE : hash;
  }

  async #addCodes(accounts: (readonly [string, Uint8Array])[]): Promise<void> {
    const wanted = new Map(accounts.map(([address, hash]) => [toHex(hash), { address, hash }]));
    for (const hash of wanted.size > 0 ? await this.#stored([...wanted.values()].map((code) => code.hash)) : []) {
      this.#storedCodes.set(toHex(hash), hash);
      wanted.delete(toHex(hash));
    }
    await Promise.all(
      [...wanted].map(async ([name, { address, hash }]) => {
        this.#codes.set(name, await codeAt(this.#network, address, this.#block.number, hash));
      }),
    );
  }
}

function expectRoot(path: string[], root: Uint8Array): void {
  if (path[0] === undefined || !equal(keccak_256(fromHex(path[0])), root)) {
    throw new Error("the proof is about another block");
  }
}

/** The code at `address`, from the first node whose answer has the right hash. */
export async function codeAt(network: Network, address: string, block: bigint, hash: Uint8Array): Promise<Uint8Array> {
  const code = await rpcCall<string>(network.executionRpcs, "eth_getCode", [address, quantity(block)], (code) => {
    if (!equal(keccak_256(fromHex(code)), hash)) throw new Error("the code does not have the proven hash");
  });
  return fromHex(code);
}

/** What an Ethereum node answers to the same question at the same block. */
export function serverAnswer(network: Network, call: Call, block: bigint): Promise<ServerAnswer> {
  return firstAnswer(network.executionRpcs, async (url) => {
    const answer = await rpcRequest<string>(url, "eth_call", [callObject(call), quantity(block)]);
    return "result" in answer ? { outcome: "Returned", data: fromHex(answer.result) } : failure(answer.error);
  });
}

/** How Geth, Erigon and Reth say that the code broke a rule of the virtual machine. */
const HALTED =
  /^(EVM error: \w+$|out of gas|invalid opcode|invalid jump|stack (underflow|limit)|return data out of bounds|write protection|gas uint64 overflow)/;

/**
 * The outcome that `error` reports. Nodes use the same codes for their own trouble, such as a block
 * they do not have or too many requests. That says nothing about the call, so it is thrown.
 */
export function failure({ code, message, data }: RpcError): ServerAnswer {
  if (code === 3 || /^execution reverted/i.test(message)) return { outcome: "Reverted", data: fromHex(data ?? "0x") };
  if (HALTED.test(message)) return { outcome: "Halted", data: new Uint8Array() };
  throw new Error(message);
}
