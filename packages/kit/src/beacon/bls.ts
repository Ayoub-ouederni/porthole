/**
 * Ethereum sends BLS points compressed; Stellar's host functions take them uncompressed, `x || y`
 * big endian, `c1` before `c0` in G2. Decompressing also checks each point.
 */
import { bls12_381 } from "@noble/curves/bls12-381.js";

/** A 48-byte public key as 96 bytes. */
export const uncompressKey = (compressed: Uint8Array): Uint8Array =>
  bls12_381.G1.Point.fromBytes(compressed).toBytes(false);

/** A 96-byte signature as 192 bytes. */
export const uncompressSignature = (compressed: Uint8Array): Uint8Array =>
  bls12_381.G2.Point.fromBytes(compressed).toBytes(false);
