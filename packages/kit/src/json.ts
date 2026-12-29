/**
 * The JSON form of the kit's values, used by the recordings in `vectors/`: byte strings as `0x`
 * hex, 64-bit and wider integers as decimal strings, 32-bit integers as numbers.
 */

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export function toJson(value: unknown): Json {
  if (value instanceof Uint8Array) {
    let hex = "0x";
    for (const byte of value) hex += byte.toString(16).padStart(2, "0");
    return hex;
  }
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) return value.map(toJson);
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toJson(item)]));
  }
  throw new Error(`no JSON form for ${typeof value}`);
}

/** The inverse of `toJson`. The caller states the type, which the JSON does not carry. */
export function fromJson<T>(json: Json): T {
  return revive(json) as T;
}

function revive(json: Json): unknown {
  if (typeof json === "string") {
    if (/^0x([0-9a-f]{2})*$/.test(json)) {
      const bytes = new Uint8Array((json.length - 2) / 2);
      for (let index = 0; index < bytes.length; index++) {
        bytes[index] = parseInt(json.slice(2 + index * 2, 4 + index * 2), 16);
      }
      return bytes;
    }
    if (/^[0-9]+$/.test(json)) return BigInt(json);
    return json;
  }
  if (Array.isArray(json)) return json.map(revive);
  if (json !== null && typeof json === "object") {
    return Object.fromEntries(Object.entries(json).map(([key, item]) => [key, revive(item)]));
  }
  return json;
}
