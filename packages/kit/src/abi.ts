/**
 * Questions and answers in the form people write them: `balanceOf(address)(uint256)`, the notation
 * of the command line tool `cast`. Covers every type of Solidity's ABI.
 */
import { keccak_256 } from "@noble/hashes/sha3.js";
import { concat, fromHex, toHex } from "./bytes.ts";

export type AbiValue = bigint | boolean | string | Uint8Array | AbiValue[];

export type Type =
  | { kind: "uint" | "int"; bits: number; name: string }
  | { kind: "address" | "bool" | "bytes" | "string"; name: string }
  | { kind: "fixedBytes"; length: number; name: string }
  | { kind: "array"; item: Type; length: number | null; name: string }
  | { kind: "tuple"; items: Type[]; name: string };

export interface AbiFunction {
  /** Without the return types, as it is hashed for the selector. */
  signature: string;
  inputs: Type[];
  outputs: Type[];
  selector: Uint8Array;
}

/** Reads `name(types)` or `name(types)(types)`. */
export function parseFunction(text: string): AbiFunction {
  const compact = text.replace(/\s+/g, "");
  const name = /^[A-Za-z_$][\w$]*/.exec(compact)?.[0];
  if (!name) throw new Error("Write a function like balanceOf(address)(uint256)");
  const parser = new TypeParser(compact, name.length);
  const inputs = parser.tuple();
  const outputs = parser.done ? [] : parser.tuple();
  if (!parser.done) throw new Error(`Cannot read "${compact.slice(parser.position)}"`);
  const signature = `${name}(${inputs.map((type) => type.name).join(",")})`;
  const selector = keccak_256(new TextEncoder().encode(signature)).slice(0, 4);
  return { signature, inputs, outputs, selector };
}

class TypeParser {
  readonly #text: string;
  position: number;

  constructor(text: string, position: number) {
    this.#text = text;
    this.position = position;
  }

  get done(): boolean {
    return this.position === this.#text.length;
  }

  /** Types in parentheses. */
  tuple(): Type[] {
    this.#expect("(");
    const types: Type[] = [];
    if (this.#text[this.position] === ")") {
      this.position++;
      return types;
    }
    for (;;) {
      types.push(this.#type());
      if (this.#text[this.position] !== ",") break;
      this.position++;
    }
    this.#expect(")");
    return types;
  }

  #type(): Type {
    let type: Type;
    if (this.#text[this.position] === "(") {
      const items = this.tuple();
      type = { kind: "tuple", items, name: `(${items.map((item) => item.name).join(",")})` };
    } else {
      const word = /^[a-z]+\d*/.exec(this.#text.slice(this.position))?.[0] ?? "";
      this.position += word.length;
      type = elementary(word);
    }
    for (let suffix; (suffix = /^\[(\d*)\]/.exec(this.#text.slice(this.position))); ) {
      this.position += suffix[0].length;
      const length = suffix[1] ? Number(suffix[1]) : null;
      if (length === 0) throw new Error(`${type.name}[0] has no room for anything`);
      type = { kind: "array", item: type, length, name: type.name + suffix[0] };
    }
    return type;
  }

  #expect(character: string): void {
    if (this.#text[this.position] !== character) throw new Error(`Expected "${character}" in ${this.#text}`);
    this.position++;
  }
}

function elementary(word: string): Type {
  if (word === "address" || word === "bool" || word === "bytes" || word === "string") return { kind: word, name: word };
  const [, base, digits] = /^(uint|int|bytes)(\d*)$/.exec(word) ?? [];
  const size = digits ? Number(digits) : 256;
  if (base === "bytes" && size >= 1 && size <= 32) return { kind: "fixedBytes", length: size, name: word };
  if ((base === "uint" || base === "int") && size >= 8 && size <= 256 && size % 8 === 0) {
    return { kind: base, bits: size, name: `${base}${size}` };
  }
  throw new Error(`Unknown type "${word}"`);
}

export const isDynamic = (type: Type): boolean => {
  switch (type.kind) {
    case "bytes":
    case "string":
      return true;
    case "array":
      return type.length === null || isDynamic(type.item);
    case "tuple":
      return type.items.some(isDynamic);
    default:
      return false;
  }
};

/** Bytes that a value takes in the head of its tuple. */
export const headSize = (type: Type): number => {
  if (isDynamic(type)) return 32;
  if (type.kind === "array") return type.length! * headSize(type.item);
  if (type.kind === "tuple") return type.items.reduce((sum, item) => sum + headSize(item), 0);
  return 32;
};

export function encodeCall(fn: AbiFunction, values: AbiValue[]): Uint8Array {
  return concat([fn.selector, encodeTuple(fn.inputs, values)]);
}

function word(value: bigint): Uint8Array {
  return fromHex(BigInt.asUintN(256, value).toString(16).padStart(64, "0"));
}

function padded(bytes: Uint8Array): Uint8Array {
  return concat([bytes, new Uint8Array(-bytes.length & 31)]);
}

function encodeTuple(types: Type[], values: AbiValue[]): Uint8Array {
  if (types.length !== values.length) throw new Error(`Expected ${types.length} values, got ${values.length}`);
  const heads: Uint8Array[] = [];
  const tails: Uint8Array[] = [];
  let offset = types.reduce((sum, type) => sum + headSize(type), 0);
  types.forEach((type, index) => {
    const encoded = encode(type, values[index]!);
    if (!isDynamic(type)) return void heads.push(encoded);
    heads.push(word(BigInt(offset)));
    tails.push(encoded);
    offset += encoded.length;
  });
  return concat([...heads, ...tails]);
}

function encode(type: Type, value: AbiValue): Uint8Array {
  const wrong = () => new Error(`${String(value)} is not a value of type ${type.name}`);
  switch (type.kind) {
    case "uint":
    case "int": {
      if (typeof value !== "bigint") throw wrong();
      const range = type.kind === "uint" ? BigInt.asUintN(type.bits, value) : BigInt.asIntN(type.bits, value);
      if (range !== value) throw wrong();
      return word(value);
    }
    case "bool":
      if (typeof value !== "boolean") throw wrong();
      return word(value ? 1n : 0n);
    case "address":
      if (!(value instanceof Uint8Array) || value.length !== 20) throw wrong();
      return concat([new Uint8Array(12), value]);
    case "fixedBytes":
      if (!(value instanceof Uint8Array) || value.length !== type.length) throw wrong();
      return padded(value);
    case "bytes":
      if (!(value instanceof Uint8Array)) throw wrong();
      return concat([word(BigInt(value.length)), padded(value)]);
    case "string": {
      if (typeof value !== "string") throw wrong();
      const bytes = new TextEncoder().encode(value);
      return concat([word(BigInt(bytes.length)), padded(bytes)]);
    }
    case "array": {
      if (!Array.isArray(value) || (type.length !== null && type.length !== value.length)) throw wrong();
      const items = encodeTuple(value.map(() => type.item), value);
      return type.length === null ? concat([word(BigInt(value.length)), items]) : items;
    }
    case "tuple":
      if (!Array.isArray(value)) throw wrong();
      return encodeTuple(type.items, value);
  }
}

/** The returned values. Throws if `data` is not an encoding of the function's return types. */
export function decodeResult(fn: AbiFunction, data: Uint8Array): AbiValue[] {
  return decodeTuple(fn.outputs, data, 0);
}

/** The text of `require(condition, "text")`, if a revert came with one. */
export function revertReason(data: Uint8Array): string | null {
  if (!toHex(data).startsWith("0x08c379a0")) return null;
  try {
    return decodeResult(parseFunction("Error()(string)"), data.slice(4))[0] as string;
  } catch {
    // Any contract can begin like this and go on as it likes.
    return null;
  }
}

function slice(data: Uint8Array, start: number, length: number): Uint8Array {
  if (start + length > data.length) throw new Error("the answer is shorter than its type");
  return data.slice(start, start + length);
}

const readWord = (data: Uint8Array, start: number): bigint => BigInt(toHex(slice(data, start, 32)));

function readSize(data: Uint8Array, start: number): number {
  const size = readWord(data, start);
  if (size > BigInt(data.length)) throw new Error("the answer is shorter than its type");
  return Number(size);
}

function decodeTuple(types: Type[], data: Uint8Array, start: number): AbiValue[] {
  let head = start;
  return types.map((type) => {
    const value = decode(type, data, isDynamic(type) ? start + readSize(data, head) : head);
    head += headSize(type);
    return value;
  });
}

/** Part of a word whose other bytes have to be zero. */
function readBytes(type: Type, data: Uint8Array, start: number, from: number, to: number): Uint8Array {
  const word = slice(data, start, 32);
  if (word.some((byte, index) => byte !== 0 && (index < from || index >= to))) throw notA(type);
  return word.slice(from, to);
}

const notA = (type: Type): Error => new Error(`the answer is not of type ${type.name}`);

/** As strict as Solidity: what no contract would write for this type was meant as another one. */
function decode(type: Type, data: Uint8Array, start: number): AbiValue {
  switch (type.kind) {
    case "uint": {
      const value = readWord(data, start);
      if (BigInt.asUintN(type.bits, value) !== value) throw notA(type);
      return value;
    }
    case "int": {
      const value = BigInt.asIntN(256, readWord(data, start));
      if (BigInt.asIntN(type.bits, value) !== value) throw notA(type);
      return value;
    }
    case "bool": {
      const value = readWord(data, start);
      if (value > 1n) throw notA(type);
      return value === 1n;
    }
    case "address":
      return readBytes(type, data, start, 12, 32);
    case "fixedBytes":
      return readBytes(type, data, start, 0, type.length);
    case "bytes":
      return slice(data, start + 32, readSize(data, start));
    case "string":
      return new TextDecoder().decode(slice(data, start + 32, readSize(data, start)));
    case "array": {
      const length = type.length ?? readSize(data, start);
      const first = type.length === null ? start + 32 : start;
      if (first + length * headSize(type.item) > data.length) throw new Error("the answer is shorter than its type");
      return decodeTuple(new Array<Type>(length).fill(type.item), data, first);
    }
    case "tuple":
      return decodeTuple(type.items, data, start);
  }
}

/** Reads an address of Ethereum. If it has capital letters, they must be right. */
export function readAddress(text: string): Uint8Array {
  if (!/^0x[0-9a-fA-F]{40}$/.test(text)) throw new Error(`"${text}" is not an Ethereum address`);
  const address = fromHex(text);
  const digits = text.slice(2);
  const isPlain = digits === digits.toLowerCase() || digits === digits.toUpperCase();
  if (!isPlain && text !== formatAddress(address)) throw new Error(`"${text}" has a typo: its capital letters do not fit the rest`);
  return address;
}

/** An address as wallets show it. Its capital letters are a checksum (EIP-55). */
export function formatAddress(address: Uint8Array): string {
  const digits = toHex(address).slice(2);
  const hash = toHex(keccak_256(new TextEncoder().encode(digits))).slice(2);
  return `0x${[...digits].map((digit, index) => (parseInt(hash[index]!, 16) > 7 ? digit.toUpperCase() : digit)).join("")}`;
}

/** Reads an argument as a person types it. Lists are written like `[1, 2]`, tuples also like `(1, true)`. */
export function parseValue(type: AbiFunction["inputs"][number], text: string): AbiValue {
  const trimmed = text.trim();
  switch (type.kind) {
    case "uint":
    case "int":
      if (!/^(-?\d+|0x[0-9a-fA-F]+)$/.test(trimmed)) throw new Error(`"${trimmed}" is not a whole number`);
      return BigInt(trimmed);
    case "bool":
      if (trimmed !== "true" && trimmed !== "false") throw new Error(`"${trimmed}" is neither true nor false`);
      return trimmed === "true";
    case "address":
      return readAddress(trimmed);
    case "fixedBytes":
    case "bytes":
      return fromHex(trimmed);
    case "string":
      return text;
    case "array":
    case "tuple": {
      const items = parseList(trimmed);
      if (type.kind === "tuple" && items.length !== type.items.length) throw new Error(`${type.name} is longer`);
      return items.map((item, index) =>
        parseValue(
          type.kind === "tuple" ? type.items[index]! : type.item,
          typeof item === "string" ? item : JSON.stringify(item),
        ),
      );
    }
  }
}

/** The items of a list. Numbers stay text, because JSON would round the large ones. */
function parseList(text: string): unknown[] {
  const quoted = text.replace(/"(?:[^"\\]|\\.)*"|[()]|[^\s",[\]()]+/g, (part) => {
    if (part.startsWith('"')) return part;
    return part === "(" ? "[" : part === ")" ? "]" : JSON.stringify(part);
  });
  try {
    const items: unknown = JSON.parse(quoted);
    if (Array.isArray(items)) return items;
  } catch {
    // Said below.
  }
  throw new Error(`"${text}" is not a list`);
}

/** The inverse, for display. */
export function formatValue(value: AbiValue): string {
  if (value instanceof Uint8Array) return toHex(value);
  if (Array.isArray(value)) return `[${value.map(formatValue).join(", ")}]`;
  return String(value);
}
