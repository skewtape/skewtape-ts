/**
 * MessagePack, the subset an exchange action holds.
 *
 * Hyperliquid hashes an action's MessagePack bytes (msgpack.packb in its
 * Python SDK: maps keep their keys' insertion order, strings use the
 * str8/16/32 formats), and a byte off is another hash and a refused
 * signature. This writes what an order action holds: plain objects (their
 * keys in insertion order), arrays, strings, safe integers, booleans and
 * null, each in the smallest format, as msgpack.packb does. Anything else
 * is refused rather than guessed.
 */

export type Packable = null | boolean | number | string | readonly Packable[] | { readonly [key: string]: Packable };

export function packb(value: Packable): Uint8Array {
  const out: number[] = [];
  pack(value, out);
  return Uint8Array.from(out);
}

const be = (n: number, bytes: number): number[] => {
  const out: number[] = [];
  for (let i = bytes - 1; i >= 0; i--) out.push(Math.floor(n / 2 ** (8 * i)) % 256);
  return out;
};

function pack(v: Packable, out: number[]): void {
  if (v === null) {
    out.push(0xc0);
  } else if (v === true) {
    out.push(0xc3);
  } else if (v === false) {
    out.push(0xc2);
  } else if (typeof v === "number") {
    packInt(v, out);
  } else if (typeof v === "string") {
    const b = new TextEncoder().encode(v);
    const n = b.length;
    if (n < 32) out.push(0xa0 | n);
    else if (n < 2 ** 8) out.push(0xd9, n);
    else if (n < 2 ** 16) out.push(0xda, ...be(n, 2));
    else out.push(0xdb, ...be(n, 4));
    for (const x of b) out.push(x);
  } else if (Array.isArray(v)) {
    const n = v.length;
    if (n < 16) out.push(0x90 | n);
    else if (n < 2 ** 16) out.push(0xdc, ...be(n, 2));
    else out.push(0xdd, ...be(n, 4));
    for (const item of v as readonly Packable[]) pack(item, out);
  } else if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const entries = Object.entries(v);
    const n = entries.length;
    if (n < 16) out.push(0x80 | n);
    else if (n < 2 ** 16) out.push(0xde, ...be(n, 2));
    else out.push(0xdf, ...be(n, 4));
    for (const [key, item] of entries) {
      pack(key, out);
      pack(item, out);
    }
  } else {
    throw new TypeError(`msgpack: ${typeof v} is not written (an action holds objects, arrays, strings, integers, booleans and null)`);
  }
}

function packInt(v: number, out: number[]): void {
  if (!Number.isSafeInteger(v)) throw new TypeError(`msgpack: ${v} is not a safe integer`);
  if (v >= 0 && v < 0x80) out.push(v);
  else if (v >= -32 && v < 0) out.push(v & 0xff);
  else if (v >= 0) {
    if (v < 2 ** 8) out.push(0xcc, v);
    else if (v < 2 ** 16) out.push(0xcd, ...be(v, 2));
    else if (v < 2 ** 32) out.push(0xce, ...be(v, 4));
    else out.push(0xcf, ...be(v, 8));
  } else if (v >= -(2 ** 7)) out.push(0xd0, v & 0xff);
  else if (v >= -(2 ** 15)) out.push(0xd1, ...be(v + 2 ** 16, 2));
  else if (v >= -(2 ** 31)) out.push(0xd2, ...be(v + 2 ** 32, 4));
  else {
    // int64: two's complement over 8 bytes.
    const big = BigInt.asUintN(64, BigInt(v));
    out.push(0xd3);
    for (let i = 7; i >= 0; i--) out.push(Number((big >> BigInt(8 * i)) & 0xffn));
  }
}
