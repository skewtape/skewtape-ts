/**
 * Fees from the schedule: the row in force for a fill and the fee it gives,
 * exactly as Skewtape computes them (tape's internal/fees,
 * docs.skewtape.com/fees). The fee is kept as an exact fraction until it is
 * rounded, as the row says, to a step given in millionths of a dollar; a
 * minimum, when the row has one, raises a fee that is above zero after
 * rounding. conformance/fees.json pins every case, and the tests run all of it.
 */

import { SkewtapeError } from "./errors.js";
import { Rat, parseInt64, parseMicros } from "./exact.js";

export const COLLATERAL_MICROS_DECIMALS = 6;
export const FALLBACK_CATEGORY = "*";
/**
 * A Polymarket fee_category joins several rows' names ("finance|mentions")
 * when those rows charge alike and the venue's data does not say which is the
 * market's.
 */
const JOINED_VENUE = "polymarket";
const JOINED_SEPARATOR = "|";
const MICROS_PER_UNIT = 1_000_000n;

/** A fee that cannot be computed: an unknown formula or rounding, a missing parameter, a size out of range. */
export class FeeError extends SkewtapeError {}

/** One row of the fee schedule, read from the API's Fee or the same shape. */
export interface FeeRow {
  venue: string;
  category: string;
  /** Microseconds since the epoch. */
  effectiveFrom: bigint;
  effectiveTo: bigint | null;
  formula: string;
  rounding: string;
  takerParams: Record<string, bigint>;
  makerRebateParams: Record<string, bigint>;
  minFeeMicros: bigint | null;
}

/** What a fee row can be given as: the API's Fee (snake_case) or a FeeRow. */
export type FeeRowInput = FeeRow | Record<string, unknown>;

function intMap(v: unknown): Record<string, bigint> {
  if (v === null || v === undefined) return {};
  if (typeof v !== "object") throw new FeeError(`${String(v)} is not a parameter map`);
  const out: Record<string, bigint> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = parseInt64(x, k);
  return out;
}

/** A FeeRow from the API's Fee, its JSON, or a FeeRow. */
export function feeRowOf(row: FeeRowInput): FeeRow {
  if ("effectiveFrom" in row && typeof row.effectiveFrom === "bigint") return row as FeeRow;
  const r = row as Record<string, unknown>;
  if (r.effective_from === undefined || r.effective_from === null) throw new FeeError("a fee row needs effective_from");
  const min = r.min_fee_micros;
  return {
    venue: String(r.venue),
    category: String(r.category),
    effectiveFrom: parseMicros(r.effective_from, "effective_from"),
    effectiveTo: r.effective_to === null || r.effective_to === undefined || r.effective_to === "" ? null : parseMicros(r.effective_to, "effective_to"),
    formula: String(r.formula),
    rounding: String(r.rounding),
    takerParams: intMap(r.taker_params),
    makerRebateParams: intMap(r.maker_rebate_params),
    minFeeMicros: min === null || min === undefined || min === "" ? null : parseInt64(min, "min_fee_micros"),
  };
}

/** A millionth-of-a-dollar amount in raw units at decimals. */
export function microsToRaw(micros: bigint, decimals: number): bigint {
  if (decimals < 0 || decimals > 18 || !Number.isInteger(decimals)) throw new FeeError(`decimals ${decimals} out of range`);
  if (decimals >= COLLATERAL_MICROS_DECIMALS) return micros * 10n ** BigInt(decimals - COLLATERAL_MICROS_DECIMALS);
  const factor = 10n ** BigInt(COLLATERAL_MICROS_DECIMALS - decimals);
  if (micros % factor !== 0n) throw new FeeError(`${micros} micros is not representable at ${decimals} decimals`);
  return micros / factor;
}

/**
 * A fee formula's value for size shares against notional collateral (any one
 * unit for both), exact, before rounding and any minimum: the one port of
 * tape's internal/fees formulas, which takerFeeRaw and sk.quote both use.
 */
export function exactFee(formula: string, params: Record<string, bigint>, size: bigint, notional: bigint): Rat {
  switch (formula) {
    case "quadratic": {
      const rate = params.rate_micros;
      if (rate === undefined) throw new FeeError("quadratic needs rate_micros");
      if (rate < 0n) throw new FeeError("rate_micros must be >= 0");
      if (rate === 0n || notional === 0n || notional === size) return new Rat(0n);
      return new Rat(rate * notional * (size - notional), size * MICROS_PER_UNIT);
    }
    case "complement": {
      const rate = params.rate_micros;
      if (rate === undefined) throw new FeeError("complement needs rate_micros");
      if (rate < 0n) throw new FeeError("rate_micros must be >= 0");
      return new Rat(rate * (size - notional), MICROS_PER_UNIT);
    }
    case "flat_bps": {
      const bps = params.bps;
      if (bps === undefined) throw new FeeError("flat_bps needs bps");
      if (bps < 0n) throw new FeeError("bps must be >= 0");
      return new Rat(notional * bps, 10_000n);
    }
    case "min_price": {
      // rate x size x min(p, 1 - p): the fee on the cheaper side's price (predict.fun).
      const rate = params.rate_micros;
      if (rate === undefined) throw new FeeError("min_price needs rate_micros");
      if (rate < 0n) throw new FeeError("rate_micros must be >= 0");
      const cheaper = notional < size - notional ? notional : size - notional;
      return new Rat(rate * cheaper, MICROS_PER_UNIT);
    }
    case "notional_quadratic": {
      // rate x notional x p x (1 - p): the quadratic curve on the notional (Opinion).
      const rate = params.rate_micros;
      if (rate === undefined) throw new FeeError("notional_quadratic needs rate_micros");
      if (rate < 0n) throw new FeeError("rate_micros must be >= 0");
      if (rate === 0n || notional === 0n || notional === size) return new Rat(0n);
      return new Rat(rate * notional * notional * (size - notional), size * size * MICROS_PER_UNIT);
    }
    case "cent_bucket_bps": {
      // notional x whole basis points of the price's cent bucket i: peak x min(i, 100 - i) / 50,
      // cut down (Myriad's order book). i is the price in cents, to the nearest cent, a half cent up.
      const peak = params.peak_bps;
      if (peak === undefined) throw new FeeError("cent_bucket_bps needs peak_bps");
      if (peak < 0n) throw new FeeError("peak_bps must be >= 0");
      const bucket = (200n * notional + size) / (2n * size);
      const side = bucket < 100n - bucket ? bucket : 100n - bucket;
      const bps = (peak * (side > 0n ? side : 0n)) / 50n;
      return new Rat(notional * bps, 10_000n);
    }
    case "zero":
      return new Rat(0n);
    default:
      throw new FeeError(`unknown formula ${formula}`);
  }
}

function roundFee(exact: Rat, mode: string, step: bigint): bigint {
  if (exact.n < 0n) throw new FeeError("negative fee");
  if (step <= 0n) step = 1n;
  if (mode === "none") {
    if (!exact.isInt()) throw new FeeError("rounding none needs an integer fee");
    return exact.n;
  }
  if (mode !== "down" && mode !== "up" && mode !== "nearest") throw new FeeError(`unknown rounding ${mode}`);
  const den = exact.d * step;
  let q = exact.n / den;
  const r = exact.n % den;
  if (mode === "up" && r !== 0n) q += 1n;
  else if (mode === "nearest" && 2n * r >= den) q += 1n;
  return q * step;
}

/**
 * The taker fee in raw units for sizeRaw shares against notionalRaw
 * collateral, both at decimals, under row: the formula exactly, rounded to
 * round_step_micros (1 raw unit without one), then raised to min_fee_micros
 * when it is above zero and below it.
 */
export function takerFeeRaw(row: FeeRowInput, sizeRaw: bigint, notionalRaw: bigint, decimals: number): bigint {
  return takerFeeOf(feeRowOf(row), sizeRaw, notionalRaw, decimals);
}

/** A fee's terms alone: what takerFeeOf reads of a row. */
export type FeeTerms = Pick<FeeRow, "formula" | "rounding" | "takerParams" | "minFeeMicros">;

/**
 * takerFeeRaw over a fee's terms alone, for callers that hold no whole row:
 * sk.quote computes its fees with it at 6 decimals.
 */
export function takerFeeOf(fee: FeeTerms, sizeRaw: bigint, notionalRaw: bigint, decimals: number): bigint {
  if (sizeRaw <= 0n) throw new FeeError("size_raw must be positive");
  if (notionalRaw < 0n || notionalRaw > sizeRaw) throw new FeeError("notional_raw must be between 0 and size_raw");
  const exact = exactFee(fee.formula, fee.takerParams, sizeRaw, notionalRaw);
  const stepMicros = fee.takerParams.round_step_micros ?? 0n;
  let rounded = roundFee(exact, fee.rounding, stepMicros > 0n ? microsToRaw(stepMicros, decimals) : 1n);
  if (fee.minFeeMicros !== null && rounded > 0n) {
    const min = microsToRaw(fee.minFeeMicros, decimals);
    if (rounded < min) rounded = min;
  }
  return rounded;
}

/**
 * The maker's fee on venues that charge makers (maker_fee_rate_micros in
 * maker_rebate_params, quadratic, with the row's rounding and step); zero
 * elsewhere. A rebate share is data about the venue, not a fee, and is not
 * applied.
 */
export function makerFeeRaw(row: FeeRowInput, sizeRaw: bigint, notionalRaw: bigint, decimals: number): bigint {
  const r = feeRowOf(row);
  const rate = r.makerRebateParams.maker_fee_rate_micros ?? 0n;
  if (rate === 0n) return 0n;
  const params: Record<string, bigint> = { rate_micros: rate };
  if (r.takerParams.round_step_micros !== undefined) params.round_step_micros = r.takerParams.round_step_micros;
  return takerFeeRaw({ ...r, formula: "quadratic", takerParams: params, makerRebateParams: {} }, sizeRaw, notionalRaw, decimals);
}

function inForce(r: FeeRow, at: bigint): boolean {
  return r.effectiveFrom <= at && (r.effectiveTo === null || at < r.effectiveTo);
}

/**
 * The row in force for a fill of venue at time at (microseconds, a Date or
 * an ISO string): the market's fee_category if a row has it, else the row
 * with category *; of several, the latest effective_from. A Polymarket
 * fee_category that joins names ("finance|mentions") gives the terms its rows
 * share, under the joined name, while every one of them is in force and
 * charges alike, and never the * row. Undefined when no row applies.
 */
export function selectFeeRow(rows: Iterable<FeeRowInput>, venue: string, category: string | null | undefined, at: bigint | Date | string): FeeRow | undefined {
  const t = typeof at === "bigint" ? at : parseMicros(at, "at");
  const all = [...rows].map(feeRowOf).filter((r) => r.venue === venue);
  if (venue === JOINED_VENUE && category && category.includes(JOINED_SEPARATOR)) return joinedRow(all, category, t);
  const wanted = category && category !== FALLBACK_CATEGORY ? [category, FALLBACK_CATEGORY] : [FALLBACK_CATEGORY];
  for (const cat of wanted) {
    const best = rowInForce(all, cat, t);
    if (best) return best;
  }
  return undefined;
}

function rowInForce(rows: FeeRow[], category: string, at: bigint): FeeRow | undefined {
  let best: FeeRow | undefined;
  for (const r of rows) {
    if (r.category === category && inForce(r, at) && (best === undefined || r.effectiveFrom > best.effectiveFrom)) best = r;
  }
  return best;
}

function joinedRow(rows: FeeRow[], key: string, at: bigint): FeeRow | undefined {
  let out: FeeRow | undefined;
  for (const name of key.split(JOINED_SEPARATOR)) {
    const r = rowInForce(rows, name, at);
    if (r === undefined || (out !== undefined && !sameTerms(out, r))) return undefined;
    if (out === undefined) {
      out = { ...r, category: key };
      continue;
    }
    if (r.effectiveFrom > out.effectiveFrom) out.effectiveFrom = r.effectiveFrom;
    if (r.effectiveTo !== null && (out.effectiveTo === null || r.effectiveTo < out.effectiveTo)) out.effectiveTo = r.effectiveTo;
  }
  return out;
}

/** Whether two rows charge alike: everything but the name, period and source. */
function sameTerms(a: FeeRow, b: FeeRow): boolean {
  return a.formula === b.formula && a.rounding === b.rounding && a.minFeeMicros === b.minFeeMicros && sameParams(a.takerParams, b.takerParams) && sameParams(a.makerRebateParams, b.makerRebateParams);
}

function sameParams(a: Record<string, bigint>, b: Record<string, bigint>): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
}
