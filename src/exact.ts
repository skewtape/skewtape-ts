/**
 * Exact numbers for fees and the backtest: fractions of BigInts, times in
 * microseconds since the epoch, and the formats the Python SDK prints, so
 * both SDKs give the same strings for the same values.
 */

import { SkewtapeError } from "./errors.js";

function gcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) [a, b] = [b, a % b];
  return a;
}

/** An exact fraction, always reduced, with a positive denominator. */
export class Rat {
  readonly n: bigint;
  readonly d: bigint;

  constructor(n: bigint, d: bigint = 1n) {
    if (d === 0n) throw new SkewtapeError("division by zero");
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = gcd(n, d) || 1n;
    this.n = n / g;
    this.d = d / g;
  }

  static of(v: bigint | number): Rat {
    return new Rat(BigInt(v));
  }

  add(o: Rat): Rat {
    return new Rat(this.n * o.d + o.n * this.d, this.d * o.d);
  }

  mul(o: Rat): Rat {
    return new Rat(this.n * o.n, this.d * o.d);
  }

  cmp(o: Rat): number {
    const l = this.n * o.d;
    const r = o.n * this.d;
    return l < r ? -1 : l > r ? 1 : 0;
  }

  isInt(): boolean {
    return this.d === 1n;
  }

  /** The largest integer at or below. */
  floor(): bigint {
    const q = this.n / this.d;
    return this.n < 0n && this.n % this.d !== 0n ? q - 1n : q;
  }
}

/** floor(x + 1/2): a half rounds toward the larger integer. */
export function roundHalfUp(x: Rat): bigint {
  return x.add(new Rat(1n, 2n)).floor();
}

/** An exact fraction as a decimal string when it ends ("0.58", "-3"), else "n/d". */
export function fractionStr(x: Rat): string {
  let den = x.d;
  let twos = 0;
  let fives = 0;
  while (den % 2n === 0n) {
    den /= 2n;
    twos++;
  }
  while (den % 5n === 0n) {
    den /= 5n;
    fives++;
  }
  if (den !== 1n) return `${x.n}/${x.d}`;
  const places = Math.max(twos, fives);
  const abs = x.n < 0n ? -x.n : x.n;
  const scaled = abs * (10n ** BigInt(places) / x.d);
  const sign = x.n < 0n ? "-" : "";
  if (places === 0) return `${sign}${scaled}`;
  const digits = scaled.toString().padStart(places + 1, "0");
  const whole = digits.slice(0, -places);
  const frac = digits.slice(-places).replace(/0+$/, "");
  return frac ? `${sign}${whole}.${frac}` : `${sign}${whole}`;
}

const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
const FRACTION = /^([+-]?\d+)\s*\/\s*(\d+)$/;

/**
 * An exact fraction from a decimal string ("0.40", "1e-7"), an "n/d" string,
 * a bigint or a number (read as its shortest decimal, as String gives it).
 */
export function parseRat(value: unknown, what: string): Rat {
  if (value instanceof Rat) return value;
  if (typeof value === "bigint") return new Rat(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new SkewtapeError(`${what}: ${value} is not finite`, { code: "bad_trade" });
    return parseRat(String(value), what);
  }
  if (typeof value !== "string") throw new SkewtapeError(`${what}: ${String(value)} is not a number`, { code: "bad_trade" });
  const s = value.trim();
  const f = FRACTION.exec(s);
  if (f) return new Rat(BigInt(f[1]!), BigInt(f[2]!));
  const m = DECIMAL.exec(s);
  if (!m || (m[2] === "" && (m[3] === undefined || m[3] === ""))) throw new SkewtapeError(`${what}: ${value} is not a number`, { code: "bad_trade" });
  const digits = `${m[2] ?? ""}${m[3] ?? ""}` || "0";
  const exp = Number(m[4] ?? "0") - (m[3]?.length ?? 0);
  let r = exp >= 0 ? new Rat(BigInt(digits) * 10n ** BigInt(exp)) : new Rat(BigInt(digits), 10n ** BigInt(-exp));
  if (m[1] === "-") r = new Rat(-r.n, r.d);
  return r;
}

/** A raw integer amount from a bigint, a safe integer number or a digit string. */
export function parseInt64(value: unknown, what: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) return BigInt(value.trim());
  throw new SkewtapeError(`${what}: ${String(value)} is not an integer`, { code: "bad_trade" });
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * A time as microseconds since the epoch, from a Date or an ISO 8601 string
 * (no offset read as UTC); microseconds are kept, which a Date would drop.
 */
export function parseMicros(value: unknown, what: string): bigint {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new SkewtapeError(`${what}: not a time`, { code: "bad_trade" });
    return BigInt(value.getTime()) * 1000n;
  }
  if (typeof value !== "string") throw new SkewtapeError(`${what}: ${String(value)} is not a time`, { code: "bad_trade" });
  const m = ISO.exec(value.trim());
  if (!m) throw new SkewtapeError(`${what}: ${value} is not a time`, { code: "bad_trade" });
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? "0"));
  const frac = (m[7] ?? "").padEnd(6, "0").slice(0, 6);
  let micros = BigInt(ms) * 1000n + BigInt(frac || "0");
  const zone = m[8];
  if (zone && zone.toUpperCase() !== "Z") {
    const sign = zone.startsWith("-") ? -1n : 1n;
    const digits = zone.slice(1).replace(":", "");
    const minutes = BigInt(Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
    micros -= sign * minutes * 60_000_000n;
  }
  return micros;
}

/** Microseconds since the epoch as the Python SDK prints a UTC time: seconds, then six digits when there are microseconds, then Z. */
export function isoMicros(micros: bigint): string {
  const ms = Number(micros / 1000n - (micros < 0n && micros % 1000n !== 0n ? 1n : 0n));
  const base = new Date(ms).toISOString().slice(0, 19);
  const rem = ((micros % 1_000_000n) + 1_000_000n) % 1_000_000n;
  return rem === 0n ? `${base}Z` : `${base}.${rem.toString().padStart(6, "0")}Z`;
}
