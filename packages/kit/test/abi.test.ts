import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeResult, encodeCall, formatValue, parseFunction, parseValue, readAddress, revertReason, type AbiValue } from "../src/abi.ts";
import { fromHex, toHex } from "../src/bytes.ts";
import { formatAmount, parseAmount } from "../src/format.ts";

/** The examples of Solidity's ABI specification, https://docs.soliditylang.org/en/latest/abi-spec.html#examples. */
test("encodes the examples of the specification", () => {
  const encoded = (fn: string, args: string[]) => {
    const parsed = parseFunction(fn);
    return toHex(encodeCall(parsed, args.map((arg, index) => parseValue(parsed.inputs[index]!, arg))));
  };
  const words = (...items: string[]) => items.map((item) => item.padStart(64, "0")).join("");
  const text = (value: string) => Buffer.from(value).toString("hex").padEnd(64, "0");

  assert.equal(encoded("baz(uint32,bool)", ["69", "true"]), `0xcdcd77c0${words("45", "1")}`);
  assert.equal(
    encoded("bar(bytes3[2])", ['["0x616263","0x646566"]']),
    `0xfce353f6${text("abc")}${text("def")}`,
  );
  assert.equal(
    encoded("sam(bytes,bool,uint[])", ["0x64617665", "true", "[1,2,3]"]),
    `0xa5643bf2${words("60", "1", "a0", "4")}${text("dave")}${words("3", "1", "2", "3")}`,
  );
  assert.equal(
    encoded("f(uint256,uint32[],bytes10,bytes)", ["0x123", "[0x456, 0x789]", "0x31323334353637383930", "0x48656c6c6f2c20776f726c6421"]),
    `0x8be65246${words("123", "80")}${text("1234567890")}${words("e0", "2", "456", "789", "d")}${text("Hello, world!")}`,
  );
  assert.equal(
    encoded("g(uint256[][],string[])", ["[[1,2],[3]]", '["one","two","three"]']),
    `0x2289b18c${words("40", "140", "2", "40", "a0", "2", "1", "2", "1", "3", "3", "60", "a0", "e0", "3")}${text("one")}${words("3")}${text("two")}${words("5")}${text("three")}`,
  );
});

test("reads back what it writes", () => {
  const fn = parseFunction("f()(int8,(address,bytes)[],string,uint64[2],bool)");
  const values: AbiValue[] = [-5n, [[new Uint8Array(20).fill(7), fromHex("0x0102")]], "Zürich", [1n, 2n ** 64n - 1n], false];
  const echo = parseFunction("f(int8,(address,bytes)[],string,uint64[2],bool)");
  const read = decodeResult(fn, encodeCall(echo, values).slice(4));
  assert.deepEqual(read, values);
  assert.equal(formatValue(read), `[-5, [[0x${"07".repeat(20)}, 0x0102]], Zürich, [1, 18446744073709551615], false]`);
});

test("says what is wrong with a question or an answer", () => {
  assert.throws(() => parseFunction("balanceOf"), /Expected "\("/);
  assert.throws(() => parseFunction("f(uint7)"), /Unknown type "uint7"/);
  assert.throws(() => parseFunction("f(uint256)(uint256)x"), /Cannot read "x"/);
  const { inputs } = parseFunction("f(uint8,address,bool)");
  assert.throws(() => parseValue(inputs[0]!, "1.5"), /not a whole number/);
  assert.throws(() => parseValue(parseFunction("f(uint8[])").inputs[0]!, "[1,2"), /not a list/);
  assert.throws(() => encodeCall(parseFunction("f(uint8)"), [256n]), /not a value of type uint8/);
  assert.throws(() => parseValue(inputs[1]!, "0x12"), /not an Ethereum address/);
  const address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
  for (const fine of [address, address.toLowerCase()]) assert.equal(toHex(readAddress(fine)), address.toLowerCase());
  assert.throws(() => readAddress(address.replace("3606", "3607")), /has a typo/);
  assert.throws(() => decodeResult(parseFunction("f()(uint256)"), new Uint8Array(31)), /shorter than its type/);
  assert.throws(() => decodeResult(parseFunction("f()(uint256[])"), new Uint8Array(64).fill(255)), /shorter than its type/);
  // Would take the memory of the whole computer if somebody made room first.
  assert.throws(() => decodeResult(parseFunction("f()(uint256[4000000000])"), new Uint8Array(64)), /shorter than its type/);
  assert.throws(() => decodeResult(parseFunction("f()(string[4000000000])"), new Uint8Array(64)), /shorter than its type/);
  assert.throws(() => parseFunction("f()(uint256[0])"), /no room/);
});

test("does not read a number as something else", () => {
  const read = (type: string, word: string) => decodeResult(parseFunction(`f()(${type})`), fromHex(`0x${word}`))[0];
  const small = "906ee92809ad".padStart(64, "0");
  const large = "f".repeat(64);
  assert.equal(read("uint48", small), 0x906ee92809adn);
  assert.equal(read("int8", large), -1n);
  assert.equal(read("bool", "1".padStart(64, "0")), true);
  for (const type of ["bool", "bytes4", "bytes31", "uint8", "uint40", "int48"]) assert.throws(() => read(type, small), /not of type/, type);
  for (const type of ["bool", "address", "uint248"]) assert.throws(() => read(type, large), /not of type/, type);
});

test("shows a reason only if there is one", () => {
  const error = (rest: string) => fromHex(`0x08c379a0${rest}`);
  assert.equal(revertReason(error(["20", "2"].map((word) => word.padStart(64, "0")).join("") + "6e6f".padEnd(64, "0"))), "no");
  assert.equal(revertReason(error("ff".repeat(40))), null);
  assert.equal(revertReason(new Uint8Array()), null);
});

test("writes amounts exactly", () => {
  assert.equal(formatAmount(1234567n, 3), "1,234.567");
  assert.equal(formatAmount(25_0000000n, 7), "25");
  assert.equal(formatAmount(5n, 7), "0.0000005");
  assert.equal(formatAmount(-1234n, 0), "-1,234");
  assert.equal(formatAmount(0n, 6), "0");
  assert.equal(formatAmount(1000000100n, 6), "1,000.0001");
  assert.equal(parseAmount("1.5", 3), 1500n);
  assert.equal(parseAmount("25", 7), 25_0000000n);
  for (const wrong of ["", "-1", "1e3", "1.23456789", ".5", "1,000"]) assert.throws(() => parseAmount(wrong, 7), /not an amount/);
});
