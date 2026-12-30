/** Ways to lie to Porthole. The demo tries them all; none may ever change an answer. */
import { keccak_256 } from "@noble/hashes/sha3.js";
import { equal } from "./bytes.ts";
import type { Evidence } from "./porthole.ts";
import type { Update } from "./types.ts";

export interface Lie {
  id: string;
  title: string;
  /** What a careful attacker would try next, or why this one is tempting. */
  description: string;
  /** Names of the errors that are a correct refusal. */
  refusals: string[];
  /** `value` is a stored number that the answer depends on, or null for whatever was read last. */
  tell(evidence: Evidence, value: Uint8Array | null): Evidence;
}

function changed(bytes: Uint8Array, position: number): Uint8Array {
  const copy = Uint8Array.from(bytes);
  copy[position] = copy[position]! ^ 0x01;
  return copy;
}

function find(haystack: Uint8Array, needle: Uint8Array): number {
  for (let start = 0; start + needle.length <= haystack.length; start++) {
    if (needle.every((byte, index) => haystack[start + index] === byte)) return start;
  }
  return -1;
}

function replaced(bytes: Uint8Array, position: number, value: Uint8Array): Uint8Array {
  const copy = Uint8Array.from(bytes);
  copy.set(value, position);
  return copy;
}

/** Without the zeros in front. Nothing is left of zero. */
function stripped(value: Uint8Array): Uint8Array {
  const first = value.findIndex((byte) => byte !== 0);
  return first < 0 ? new Uint8Array() : value.slice(first);
}

/** The node in which Ethereum stores `value`, or -1. Short numbers could be anywhere, so they do not count. */
function nodeWith({ proof }: Evidence, value: Uint8Array): number {
  const digits = stripped(value);
  return digits.length < 3 ? -1 : proof.nodes.findLastIndex((node) => find(node, digits) >= 0);
}

/** The first number in an answer that is stored on Ethereum just like that, or null if all are computed. */
export function storedValue(evidence: Evidence, answer: Uint8Array): Uint8Array | null {
  for (let start = 0; start + 32 <= answer.length; start += 32) {
    const word = answer.slice(start, start + 32);
    if (nodeWith(evidence, word) >= 0) return word;
  }
  return null;
}

/** The proof with the stored value made larger, and the position of the changed node. */
function withLargerValue(evidence: Evidence, value: Uint8Array | null): { nodes: Uint8Array[]; index: number } {
  const nodes = [...evidence.proof.nodes];
  const index = value ? nodeWith(evidence, value) : nodes.length - 1;
  const node = nodes[index];
  if (!node) throw new Error("the value is not in the proof as it is");
  // A node of the trie ends with what is stored there.
  nodes[index] = changed(node, value ? find(node, stripped(value)) : node.length - 1);
  return { nodes, index };
}

function withLastUpdate(evidence: Evidence, change: (update: Update) => Update): Evidence {
  const { updates } = evidence;
  const last = updates.at(-1);
  if (!last) throw new Error("the evidence has no update");
  return { ...evidence, updates: [...updates.slice(0, -1), change(last)] };
}

/**
 * Changes the stored value and then computes every hash above it again, up to the block's state
 * root. The trie proof is flawless; it only belongs to a block that never existed.
 */
function forge(evidence: Evidence, value: Uint8Array | null): Evidence {
  const { nodes, index } = withLargerValue(evidence, value);
  let before = keccak_256(evidence.proof.nodes[index]!);
  let after = keccak_256(nodes[index]!);
  for (;;) {
    const parent = nodes.findIndex((node) => find(node, before) >= 0);
    if (parent < 0) break;
    const old = nodes[parent]!;
    const forged = replaced(old, find(old, before), after);
    nodes[parent] = forged;
    before = keccak_256(old);
    after = keccak_256(forged);
  }
  return withLastUpdate({ ...evidence, proof: { ...evidence.proof, nodes } }, (update) => {
    const position = find(update.execution.header, before);
    if (position < 0) throw new Error("the proof does not end in this block");
    const header = replaced(update.execution.header, position, after);
    return { ...update, execution: { ...update.execution, header } };
  });
}

export const lies: Lie[] = [
  {
    id: "value",
    title: "Change the stored value",
    description: "One bit of the number that Ethereum stores.",
    refusals: ["StorageNotProven"],
    tell: (evidence, value) => ({
      ...evidence,
      proof: { ...evidence.proof, nodes: withLargerValue(evidence, value).nodes },
    }),
  },
  {
    id: "forge",
    title: "Change it and redo every hash above",
    description: "Now the proof fits together again, up to the block header.",
    refusals: ["BadExecutionProof"],
    tell: forge,
  },
  {
    id: "code",
    title: "Change the contract's code",
    description: "One bit of the program that answers.",
    refusals: ["CodeNotProven"],
    tell: ({ updates, block, proof }) => {
      const longest = proof.codes.reduce((best, code) => (code.length > best.length ? code : best), new Uint8Array());
      if (longest.length === 0) throw new Error("the proof contains no code");
      const middle = longest.length >> 1;
      const codes = proof.codes.map((code) => (equal(code, longest) ? changed(code, middle) : code));
      return { updates, block, proof: { ...proof, codes } };
    },
  },
  {
    id: "block",
    title: "Change the block",
    description: "One bit of the state root in the header.",
    refusals: ["BadExecutionProof"],
    tell: (evidence) =>
      withLastUpdate(evidence, (update) => ({
        ...update,
        // Two prefixes of 3 and 1 bytes, two hashes of 32 and an address of 20 with theirs, and
        // one more prefix come first.
        execution: { ...update.execution, header: changed(update.execution.header, 3 + 33 + 33 + 21 + 1) },
      })),
  },
  {
    id: "final",
    title: "Call another block final",
    description: "The validators signed a block that names the final one.",
    refusals: ["BadFinalityProof"],
    tell: (evidence) =>
      withLastUpdate(evidence, (update) => ({
        ...update,
        finalized: { ...update.finalized, stateRoot: changed(update.finalized.stateRoot, 0) },
      })),
  },
  {
    id: "signature",
    title: "Change what was signed",
    description: "The signature is real, but for another block.",
    refusals: ["BadSignature"],
    tell: (evidence) =>
      withLastUpdate(evidence, (update) => ({
        ...update,
        attested: { ...update.attested, bodyRoot: changed(update.attested.bodyRoot, 0) },
      })),
  },
  {
    id: "signers",
    title: "Claim too few signers",
    description: "Only half of the committee takes part.",
    refusals: ["NotEnoughSigners"],
    tell: (evidence) =>
      withLastUpdate(evidence, (update) => ({
        ...update,
        participation: update.participation.map((byte, index) => (index < 32 ? byte : 0)),
      })),
  },
];

/** A byte string that is not what it was. */
export interface Change {
  part: string;
  /** Position of the first byte that differs. */
  offset: number;
  before: Uint8Array;
  after: Uint8Array;
}

/** What a lie changed, for showing it. */
export function changes(honest: Evidence, told: Evidence): Change[] {
  const found: Change[] = [];
  const compare = (before: unknown, after: unknown, path: (string | number)[]): void => {
    if (before instanceof Uint8Array && after instanceof Uint8Array) {
      const offset = before.findIndex((byte, index) => byte !== after[index]);
      if (offset >= 0) found.push({ part: partName(path), offset, before, after });
    } else if (before && after && typeof before === "object") {
      for (const [key, value] of Object.entries(before)) {
        const name = Array.isArray(before) ? Number(key) + 1 : key;
        compare(value, (after as Record<string, unknown>)[key], [...path, name]);
      }
    }
  };
  compare(honest, told, []);
  return found;
}

function partName(path: (string | number)[]): string {
  const [last, parent] = path.toReversed();
  if (parent === "nodes") return `State proof, piece ${last}`;
  if (parent === "codes") return "The contract's code";
  if (parent === "execution") return "Header of the block";
  if (parent === "finalized") return "Header that is called final";
  if (parent === "attested") return "Header that was signed";
  return "List of who signed";
}
