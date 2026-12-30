/**
 * Writes a Stellar contract that asks one question to Ethereum, after the example in
 * `examples/fund-size`. Every type of Solidity's ABI is read into a Soroban type, except lists of
 * things that have no fixed length; then the contract returns the bytes as they are.
 */
import { encodeCall, headSize, isDynamic, parseFunction, parseValue, readAddress, type AbiValue, type Type } from "../../kit/src/abi.ts";
import { toHex } from "../../kit/src/bytes.ts";
import { Refusal } from "../../kit/src/errors.ts";
import { DEFAULT_GAS, DEFAULT_MAX_AGE } from "../../kit/src/porthole.ts";

export const REPOSITORY = "https://github.com/Ayoub-ouederni/porthole";

export interface ContractWish {
  network: "mainnet" | "sepolia";
  /** An address, or `$name` for a parameter of the new function. */
  contract: string;
  function: string;
  args: string[];
  /** What the new function is called. By default like the one on Ethereum. */
  name?: string | undefined;
  /** Address of Porthole on Stellar, for the comment. */
  porthole: string;
}

export interface Written {
  /** Name of the crate. */
  crate: string;
  /** Name of the new function. */
  name: string;
  files: { path: string; text: string }[];
  /** The Soroban type that the function returns. */
  returns: string;
  /** False if the answer is returned as bytes, because its type has no counterpart. */
  isDecoded: boolean;
}

interface Parameter {
  name: string;
  type: string;
}

/** A piece of what the Ethereum contract is sent: bytes that are always the same, or an expression. */
type Piece = { hex: string } | { value: string };

/** Soroban's limits: names of functions and parameters, and values in a tuple. */
const LONGEST_NAME = 32;
const LONGEST_PARAMETER = 30;
const LARGEST_TUPLE = 12;
/** Where rustfmt breaks lines: the whole line, and the arguments of a call or the items of a tuple. */
const LINE = 100;
const GROUP = 60;

const RESERVED = new Set(["env", "updates", "block", "proof", "input", "question", "porthole", "answer", "data"]);
const KEYWORDS = new Set(
  ("abstract as async await become box break const continue crate do dyn else enum extern false final fn for gen if impl " +
    "in let loop macro match mod move mut override priv pub ref return self static struct super trait true try type " +
    "typeof unsafe unsized use virtual where while yield").split(" "),
);

export function writeContract(wish: ContractWish): Written {
  try {
    return write(wish);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw new Refusal("BadQuestion", error instanceof Error ? error.message : undefined);
  }
}

function write(wish: ContractWish): Written {
  const fn = parseFunction(wish.function);
  if (wish.args.length !== fn.inputs.length) {
    throw new Refusal("BadQuestion", `${fn.signature} takes ${fn.inputs.length} argument${fn.inputs.length === 1 ? "" : "s"}, not ${wish.args.length}`);
  }
  const plain = fn.signature.slice(0, fn.signature.indexOf("("));
  const name = functionName(wish.name ?? snakeCase(plain));
  const parameters: Parameter[] = [];
  const target = askedContract(wish.contract, parameters);
  const input = inputOf(fn.inputs, wish, parameters);
  const { returns, value, isDecoded } = outputOf(fn.outputs);

  const helpers = helpersFor(value);
  const hidden = parameters.find((parameter) => helpers.some((helper) => helper.name === parameter.name));
  if (hidden) throw new Refusal("BadName", `"${hidden.name}" cannot be the name of a parameter here`);
  const body = [
    ...inputLines(input),
    "let question = Call {",
    "    from: BytesN::from_array(&env, &[0; 20]),",
    `    to: ${target},`,
    "    data: input,",
    `    gas: ${rustNumber(DEFAULT_GAS)},`,
    "};",
    "let porthole: Address = env.storage().instance().get(&PORTHOLE).unwrap();",
    "let answer = PortholeClient::new(&env, &porthole)",
    "    .update_and_call(&updates, &block, &question, &proof, &MAX_AGE);",
    'assert!(answer.outcome == Outcome::Returned, "Ethereum refuses");',
    ...(isDecoded ? ["let data = &answer.data;", ...value.split("\n")] : ["answer.data"]),
  ];
  const all: Parameter[] = [
    { name: "env", type: "Env" },
    ...parameters,
    { name: "updates", type: "Vec<Update>" },
    { name: "block", type: "u64" },
    { name: "proof", type: "Proof" },
  ];
  const network = wish.network === "mainnet" ? "Ethereum" : "Sepolia, Ethereum's test network";
  const struct = `Ask${name.split("_").map((word) => word.slice(0, 1).toUpperCase() + word.slice(1)).join("")}`;
  const code = `
const PORTHOLE: Symbol = symbol_short!("PORTHOLE");
/// Seconds. Ethereum needs 13 to 20 minutes to make a block final, so this cannot be much less.
const MAX_AGE: u64 = ${rustNumber(DEFAULT_MAX_AGE)};

#[contract]
pub struct ${struct};

#[contractimpl]
impl ${struct} {
    /// \`porthole\` answers for ${network}. On Stellar's test network it is
    /// ${wish.porthole}
    pub fn __constructor(env: Env, porthole: Address) {
        env.storage().instance().set(&PORTHOLE, &porthole);
    }

    /// Asks \`${fn.signature}\`.
    ///
    /// The caller gets \`updates\`, \`block\` and \`proof\` from any Ethereum server.
    /// They need no trust: with a wrong one, this fails.
${signature(name, all, returns)}
${body.map((line) => (line ? `        ${line}` : line)).join("\n")}
    }
}
${helpers.map((helper) => `\n${helper.code}\n`).join("")}`;
  const crate = name.replace(/_+$/, "").replaceAll("_", "-");
  return {
    crate,
    name,
    returns,
    isDecoded,
    files: [
      { path: "Cargo.toml", text: manifest(crate, fn.signature) },
      { path: "src/lib.rs", text: `${heading(wish, fn.signature)}#![no_std]\n\n${imports(code)}${code}` },
    ],
  };
}

const heading = ({ contract }: ContractWish, signature: string): string =>
  contract.startsWith("$")
    ? `//! A Stellar contract that asks contracts on Ethereum for \`${signature}\`, through Porthole.\n`
    : `//! A Stellar contract that asks a contract on Ethereum, through Porthole:\n//! \`${signature}\` of ${contract}\n`;

function manifest(crate: string, signature: string): string {
  return `[package]
name = "${crate}"
version = "0.1.0"
edition = "2021"
publish = false
description = "A Stellar contract that asks Ethereum for ${signature}"

[lib]
crate-type = ["cdylib"]
doctest = false

[dependencies]
porthole-types = { git = "${REPOSITORY}" }
soroban-sdk = "=30.1.0"

[profile.release]
opt-level = "z"
overflow-checks = true
debug = 0
strip = "symbols"
debug-assertions = false
panic = "abort"
codegen-units = 1
lto = true
`;
}

/** The names that the code uses, in the order of rustfmt. */
function imports(code: string): string {
  const text = code.replace(/^\s*\/\/.*$/gm, "");
  const used = (name: string) => new RegExp(`(?<![\\w:])${name}\\b`).test(text);
  const macros = ["bytes", "bytesn"].filter((name) => text.includes(`${name}!`));
  const small = ["bytes", "bytesn", "contract", "contractimpl", "symbol_short"].filter(
    (name) => !name.startsWith("bytes") || macros.includes(name),
  );
  const large = ["Address", "Bytes", "BytesN", "Env", "IntoVal", "String", "Symbol", "TryFromVal", "Val", "Vec", "I256", "U256"];
  const names = large.filter(used).join(", ");
  const line = `use soroban_sdk::{${names}};`;
  return `use porthole_types::{Call, Outcome, PortholeClient, Proof, Update};
use soroban_sdk::{${small.join(", ")}};
${line.length < LINE ? line : `use soroban_sdk::{\n    ${names},\n};`}
`;
}

function signature(name: string, parameters: Parameter[], returns: string): string {
  const list = parameters.map((parameter) => `${parameter.name}: ${parameter.type}`);
  const short = `    pub fn ${name}(${list.join(", ")}) -> ${returns} {`;
  if (short.length <= LINE) return short;
  return `    pub fn ${name}(\n${list.map((parameter) => `        ${parameter},\n`).join("")}    ) -> ${broken(returns)} {`;
}

/** A tuple that is too wide gets a line for each item. */
function broken(returns: string): string {
  if (!returns.startsWith("(") || returns.length - 2 <= GROUP) return returns;
  let depth = 0;
  const items = [""];
  for (const letter of returns.slice(1, -1)) {
    depth += "(<".includes(letter) ? 1 : ")>".includes(letter) ? -1 : 0;
    if (letter === "," && depth === 0) items.push("");
    else items.push(items.pop() + letter);
  }
  return `(\n${items.map((item) => `        ${item.trim()},\n`).join("")}    )`;
}

function functionName(name: string): string {
  if (!/^[a-z][a-z0-9_]*$/.test(name) || name.length > LONGEST_NAME) {
    throw new Refusal("BadName", `"${name}" cannot be the name of a Stellar function. Choose one with at most 32 small letters, digits and _`);
  }
  return KEYWORDS.has(name) ? `${name}_` : name;
}

/** `latestRoundData` becomes `latest_round_data`. */
const snakeCase = (name: string): string =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/\$/g, "")
    .replace(/^_+/, "")
    .toLowerCase();

const rustNumber = (value: bigint): string => value.toString().replace(/\B(?=(\d{3})+$)/g, "_");

function addParameter(parameters: Parameter[], argument: string, type: string): string {
  const name = argument.slice(1);
  const isFine = /^[a-z][a-z0-9_]*$/.test(name) && name.length <= LONGEST_PARAMETER;
  if (!isFine || RESERVED.has(name) || KEYWORDS.has(name)) {
    throw new Refusal("BadName", `"${name}" cannot be the name of a parameter here`);
  }
  const known = parameters.find((parameter) => parameter.name === name);
  if (known && known.type !== type) throw new Refusal("BadName", `"${name}" stands for two different types`);
  if (!known) parameters.push({ name, type });
  return name;
}

function askedContract(contract: string, parameters: Parameter[]): string {
  if (contract.startsWith("$")) return `${addParameter(parameters, contract, "BytesN<20>")}.clone()`;
  return `bytesn!(&env, ${toHex(readAddress(contract))})`;
}

/** What the Ethereum contract is sent. Parameters are cut out of an encoding with zeros in their place. */
function inputOf(types: Type[], { function: text, args }: ContractWish, parameters: Parameter[]): Piece[] {
  const values = types.map((type, index): AbiValue => {
    const arg = args[index]!;
    return arg.startsWith("$") ? zero(type) : parseValue(type, arg);
  });
  const encoded = toHex(encodeCall(parseFunction(text), values)).slice(2);
  const pieces: Piece[] = [];
  let done = 0;
  let head = 4;
  types.forEach((type, index) => {
    const arg = args[index]!;
    if (arg.startsWith("$")) {
      const { rust, value, before, after } = argument(type, arg.slice(1));
      addParameter(parameters, arg, rust);
      pieces.push({ hex: encoded.slice(done * 2, (head + before) * 2) }, { value });
      done = head + 32 - after;
    }
    head += headSize(type);
  });
  pieces.push({ hex: encoded.slice(done * 2) });
  return pieces.filter((piece) => "value" in piece || piece.hex.length > 0);
}

/** A parameter's Soroban type, how it becomes bytes, and how many zeros stand around it in its 32 bytes. */
function argument(type: Type, name: string): { rust: string; value: string; before: number; after: number } {
  const rust = rustType(type);
  const whole = (value: string) => ({ rust: rust!, value, before: 0, after: 0 });
  switch (type.kind) {
    case "uint":
      return whole(rust === "U256" ? `${name}.to_be_bytes()` : `U256::from_u128(&env, ${rust === "u128" ? name : `${name}.into()`}).to_be_bytes()`);
    case "int":
      return whole(rust === "I256" ? `${name}.to_be_bytes()` : `I256::from_i128(&env, ${rust === "i128" ? name : `${name}.into()`}).to_be_bytes()`);
    case "bool":
      return whole(`U256::from_u32(&env, ${name}.into()).to_be_bytes()`);
    case "address":
      return { rust: "BytesN<20>", value: `${name}.clone().into()`, before: 12, after: 0 };
    case "fixedBytes":
      return { rust: rust!, value: `${name}.clone().into()`, before: 0, after: 32 - type.length };
    default:
      throw new Refusal("UnsupportedParameter", `$${name} is of type ${type.name}, and only single values can be parameters. Write its value instead`);
  }
}

function zero(type: Type): AbiValue {
  switch (type.kind) {
    case "uint":
    case "int":
      return 0n;
    case "bool":
      return false;
    case "address":
      return new Uint8Array(20);
    case "fixedBytes":
      return new Uint8Array(type.length);
    default:
      throw new Refusal("UnsupportedParameter", `Only single values can be parameters, not ${type.name}. Write its value instead`);
  }
}

function inputLines(pieces: Piece[]): string[] {
  const code = (piece: Piece) => {
    if ("value" in piece) return piece.value;
    const number = `0x${piece.hex}`;
    const isWide = "&env, ".length + number.length > GROUP && "            ,".length + number.length <= LINE;
    return isWide ? `bytes!(\n    &env,\n    ${number}\n)` : `bytes!(&env, ${number})`;
  };
  const [first, ...rest] = pieces;
  if (rest.length === 0) return `let input = ${code(first!)};`.split("\n");
  return [`let mut input = ${code(first!)};`, ...rest.map((piece) => `input.append(&${code(piece)});`)].join("\n").split("\n");
}

/** The Soroban type for a type of Ethereum, or null if there is none. */
function rustType(type: Type): string | null {
  switch (type.kind) {
    case "uint":
      return type.bits <= 32 ? "u32" : type.bits <= 64 ? "u64" : type.bits <= 128 ? "u128" : "U256";
    case "int":
      return type.bits <= 32 ? "i32" : type.bits <= 64 ? "i64" : type.bits <= 128 ? "i128" : "I256";
    case "bool":
      return "bool";
    case "address":
      return "BytesN<20>";
    case "fixedBytes":
      return `BytesN<${type.length}>`;
    case "bytes":
      return "Bytes";
    case "string":
      return "String";
    case "array": {
      const item = isDynamic(type.item) ? null : rustType(type.item);
      return item && `Vec<${item}>`;
    }
    case "tuple": {
      const items = isDynamic(type) ? [null] : type.items.map(rustType);
      if (items.includes(null) || items.length === 0 || items.length > LARGEST_TUPLE) return null;
      return items.length === 1 ? `(${items[0]},)` : `(${items.join(", ")})`;
    }
  }
}

function outputOf(types: Type[]): { returns: string; value: string; isDecoded: boolean } {
  const rust = types.map(rustType);
  if (rust.length === 0 || rust.length > LARGEST_TUPLE || rust.includes(null)) {
    return { returns: "Bytes", value: "", isDecoded: false };
  }
  let head = 0;
  const values = types.map((type) => {
    const value = isDynamic(type) ? read(type, `uint(data, ${head})`) : read(type, String(head));
    head += headSize(type);
    return value;
  });
  if (values.length === 1) return { returns: rust[0]!, value: values[0]!, isDecoded: true };
  const line = values.join(", ");
  const isShort = line.length <= GROUP && !line.includes("\n");
  const value = isShort ? `(${line})` : `(\n${values.map((value) => `    ${indent(value)},\n`).join("")})`;
  return { returns: `(${rust.join(", ")})`, value, isDecoded: true };
}

/** The expression that reads a value at `at`, a position in `data`. */
function read(type: Type, at: string): string {
  const later = (bytes: number) => (/^\d+$/.test(at) ? String(Number(at) + bytes) : bytes === 0 ? at : `${at} + ${bytes}`);
  if (type.kind === "array") {
    const how = reader(type.item);
    const args = `data, ${at}, ${type.length === null ? "" : `${type.length}, `}${headSize(type.item)}, ${how}`;
    const body = args.length > GROUP && how.startsWith(CLOSURE) ? `${CLOSURE}{\n    ${indent(how.slice(CLOSURE.length))}\n}` : how;
    return `${type.length === null ? "list" : "items"}(${args.slice(0, -how.length)}${body})`;
  }
  if (type.kind === "tuple") {
    let offset = 0;
    const values = type.items.map((item) => {
      const value = read(item, later(offset));
      offset += headSize(item);
      return value;
    });
    return values.length === 1 ? `(${values[0]},)` : `(${values.join(", ")})`;
  }
  return `${reader(type)}(data, ${at})`;
}

const CLOSURE = "|data, at| ";
const indent = (code: string): string => code.replaceAll("\n", "\n    ");

/** The function that reads one value. */
function reader(type: Type): string {
  switch (type.kind) {
    case "uint":
      return type.bits > 128 ? "uint256" : "uint";
    case "int":
      return type.bits > 128 ? "int256" : "int";
    case "bool":
      return "flag";
    case "address":
      return "address";
    case "fixedBytes":
      return "fixed";
    case "bytes":
      return "content";
    case "string":
      return "text";
    default:
      return `${CLOSURE}${read(type, "at")}`;
  }
}

interface Helper {
  name: string;
  /** Those that it calls. They stand before it. */
  needs: string[];
  code: string;
}

/** Every function that the code may need. Like the kit, they fail on what the type does not allow. */
const HELPERS: Helper[] = [
  {
    name: "word",
    needs: [],
    code: `/// 32 bytes of an answer. Fails if it is shorter.
fn word(data: &Bytes, at: u32) -> Bytes {
    data.slice(at..at + 32)
}`,
  },
  {
    name: "empty",
    needs: [],
    code: `/// Fails if there is something where the type leaves nothing but zeros.
fn empty(rest: Bytes) {
    assert!(rest.iter().all(|byte| byte == 0));
}`,
  },
  {
    name: "uint256",
    needs: ["word"],
    code: `fn uint256(data: &Bytes, at: u32) -> U256 {
    U256::from_be_bytes(data.env(), &word(data, at))
}`,
  },
  {
    name: "int256",
    needs: ["word"],
    code: `fn int256(data: &Bytes, at: u32) -> I256 {
    I256::from_be_bytes(data.env(), &word(data, at))
}`,
  },
  {
    name: "uint",
    needs: ["uint256"],
    code: `/// A number of at most 128 bits. Fails if it is larger than its type.
fn uint<T: TryFrom<u128>>(data: &Bytes, at: u32) -> T {
    let number = uint256(data, at).to_u128().unwrap();
    T::try_from(number).ok().unwrap()
}`,
  },
  {
    name: "int",
    needs: ["int256"],
    code: `/// A number of at most 128 bits with a sign. Fails if it is larger than its type.
fn int<T: TryFrom<i128>>(data: &Bytes, at: u32) -> T {
    let number = int256(data, at).to_i128().unwrap();
    T::try_from(number).ok().unwrap()
}`,
  },
  {
    name: "flag",
    needs: ["uint"],
    code: `/// Fails if it is neither 0 nor 1.
fn flag(data: &Bytes, at: u32) -> bool {
    let number: u32 = uint(data, at);
    assert!(number < 2);
    number == 1
}`,
  },
  {
    name: "address",
    needs: ["word", "empty"],
    code: `fn address(data: &Bytes, at: u32) -> BytesN<20> {
    let word = word(data, at);
    empty(word.slice(..12));
    word.slice(12..).try_into().unwrap()
}`,
  },
  {
    name: "fixed",
    needs: ["word", "empty"],
    code: `fn fixed<const N: usize>(data: &Bytes, at: u32) -> BytesN<N> {
    let word = word(data, at);
    empty(word.slice(N as u32..));
    word.slice(..N as u32).try_into().unwrap()
}`,
  },
  {
    name: "content",
    needs: ["uint"],
    code: `/// Bytes with their length in front.
fn content(data: &Bytes, at: u32) -> Bytes {
    let length: u32 = uint(data, at);
    data.slice(at + 32..at + 32 + length)
}`,
  },
  {
    name: "text",
    needs: ["content"],
    code: `fn text(data: &Bytes, at: u32) -> String {
    content(data, at).into()
}`,
  },
  {
    name: "items",
    needs: [],
    code: `/// Items of \`size\` bytes each.
fn items<T>(data: &Bytes, at: u32, count: u32, size: u32, read: fn(&Bytes, u32) -> T) -> Vec<T>
where
    T: IntoVal<Env, Val> + TryFromVal<Env, Val>,
{
    let mut all = Vec::new(data.env());
    for index in 0..count {
        all.push_back(read(data, at + index * size));
    }
    all
}`,
  },
  {
    name: "list",
    needs: ["items", "uint"],
    code: `/// Items with their number in front.
fn list<T>(data: &Bytes, at: u32, size: u32, read: fn(&Bytes, u32) -> T) -> Vec<T>
where
    T: IntoVal<Env, Val> + TryFromVal<Env, Val>,
{
    items(data, at + 32, uint(data, at), size, read)
}`,
  },
];

function helpersFor(code: string): Helper[] {
  const wanted = new Set(HELPERS.filter(({ name }) => new RegExp(`\\b${name}\\b`).test(code)).map(({ name }) => name));
  for (const { name, needs } of HELPERS.toReversed()) if (wanted.has(name)) needs.forEach((need) => wanted.add(need));
  return HELPERS.filter(({ name }) => wanted.has(name));
}
