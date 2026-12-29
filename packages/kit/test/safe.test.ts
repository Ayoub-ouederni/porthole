import assert from "node:assert/strict";
import { test } from "node:test";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { fromHex, toHex } from "../src/bytes.ts";
import { ethereumAddress, hashTypedData, joinSignatures, readSignature, signWithKey } from "../src/safe.ts";

test("hashes the domain of EIP-712's example like the proposal", () => {
  const domain = {
    name: "Ether Mail",
    version: "1",
    chainId: 1,
    verifyingContract: "0xcccccccccccccccccccccccccccccccccccccccc",
  };
  const EIP712Domain = [
    { name: "name", type: "string" },
    { name: "version", type: "string" },
    { name: "chainId", type: "uint256" },
    { name: "verifyingContract", type: "address" },
  ];
  // The domain takes the place of the message, so its hash occurs twice.
  const hash = hashTypedData({ domain, types: { EIP712Domain }, primaryType: "EIP712Domain", message: domain });
  const expected = "f2cee375fa42b42143804025fc449deafd50cc031ca257e0b194a650a912090f";
  assert.equal(toHex(hash), toHex(keccak_256(fromHex(`1901${expected}${expected}`))));
});

test("signs like the example's wallet", () => {
  // EIP-712 uses the key keccak256("cow").
  const key = keccak_256(new TextEncoder().encode("cow"));
  assert.equal(toHex(ethereumAddress(key)), "0xcd2a3d9f938e13cd947ec05abc7fe734df8dd826");
  const digest = fromHex("0xbe609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2");
  const { owner, bytes } = signWithKey(key, digest);
  assert.deepEqual(readSignature(digest, bytes), { owner, bytes });
  assert.equal(
    toHex(bytes),
    "0x4355c47d63924e8a72e509b65029052eb6c299d53a04e167c5775fd466751c9d07299936d304c153f6443dfa05f40ff007d72911b6f72307f996231605b915621c",
  );
});

test("puts signatures in the order of the owners' addresses", () => {
  const signature = (byte: number) => ({ owner: new Uint8Array(20).fill(byte), bytes: new Uint8Array(65).fill(byte) });
  const joined = joinSignatures([signature(9), signature(2), signature(5)]);
  assert.deepEqual([joined[0], joined[65], joined[130]], [2, 5, 9]);
});
