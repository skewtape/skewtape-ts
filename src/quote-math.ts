/**
 * The arithmetic of sk.quote: the port of tape's internal/quote and the taker
 * fee formulas of internal/fees, in integers (BigInt inside, exact
 * rationals for the fees). It reads no book and calls no host; quote.ts
 * assembles its input from the quote context and the books it read.
 * conformance/quote.json (mirrored to testdata/quote_conformance.json) holds
 * the vectors both SDKs pass.
 *
 * Units: prices in micro-dollars per contract (0 to 1,000,000), sizes in
 * micro-contracts (1,000,000 a contract), money in micro-dollars, all safe
 * integers at the boundary. Fees are computed at 6 decimals for every venue.
 */

import { SkewtapeError } from "./errors.js";
import { FeeError, exactFee, takerFeeOf, type FeeTerms } from "./fees.js";

export const MICRO = 1_000_000;
const MICRO_N = 1_000_000n;

export type Side = "buy" | "sell";
export type FeeStatus = "ok" | "no_row" | "masked" | "blocked";
export type FeePer = "order" | "level";
export type Plan = "venue" | "split" | "none";
export type QuoteErrorCode = "rule_mismatch" | "venue_unreachable" | "invalid_input";

/** A quote that cannot be given; code is rule_mismatch, venue_unreachable or invalid_input, and detail the rule note, the venues and why, or what is invalid. */
export class QuoteError extends SkewtapeError {
  readonly detail: string;
  constructor(code: QuoteErrorCode, detail: string) {
    super(detail || code, { code });
    this.detail = detail;
  }
}

/** The members do not resolve alike (resolution_equal is false) and the caller did not allow it; detail is the rule note. */
export class RuleMismatchError extends QuoteError {
  constructor(detail: string) {
    super("rule_mismatch", detail);
  }
}

/** No member's book could be read; detail names each venue and why. */
export class VenueUnreachableError extends QuoteError {
  constructor(detail: string) {
    super("venue_unreachable", detail);
  }
}

/** A side, size, level or member that breaks the input's rules. */
export class InvalidQuoteInputError extends QuoteError {
  constructor(detail: string) {
    super("invalid_input", detail);
  }
}

export interface Level {
  price_micros: number;
  size_micro: number;
}

/** The side of a member's book the order takes (asks for a buy, bids for a sell), in any order, with the venue's minimum order and size step (0 for none). */
export interface Book {
  /** null reads as no level, as Go writes an empty list. */
  levels: Level[] | null;
  min_size_micro?: number;
  size_step_micro?: number;
}

/** The part of a fee row a quote computes with. */
export interface FeeSchedule {
  formula: string;
  rounding: string;
  taker_params: Record<string, number>;
  min_fee_micros?: number | null;
}

/** One member of the quote with the book read for its outcome's token; book null when the venue could not be reached, unreachable saying why. */
export interface QuoteMember {
  venue: string;
  market_id: string;
  token_id: string;
  fee_status: string;
  fee_per: string;
  fee?: FeeSchedule | null;
  book?: Book | null;
  blocked?: boolean;
  unreachable?: string;
}

export interface QuoteInput {
  event_id: string;
  side: string;
  size_micro: number;
  resolution_equal: boolean;
  rule_note: string;
  allow_rule_mismatch?: boolean;
  members: QuoteMember[];
}

/** One venue's share of a plan, walked on its book. */
export interface Leg {
  venue: string;
  market_id: string;
  token_id: string;
  size_micro: number;
  notional_micros: number;
  fee_micros: number;
  net_micros: number;
  avg_price_micros: number;
  net_avg_price_micros: number;
  fee_status: string;
}

/** One reachable member alone: its depth on the side and what the size would fill there. */
export interface VenueQuote extends Leg {
  depth_micro: number;
}

export interface Skip {
  venue: string;
  market_id: string;
  reason: "venue_unreachable" | "blocked";
  detail?: string;
}

/** The best plan, its totals and legs, every reachable member alone, the members left out and the warnings. A quote places nothing. */
export interface QuoteResult {
  event_id: string;
  side: string;
  size_micro: number;
  plan: Plan;
  filled_micro: number;
  notional_micros: number;
  fee_micros: number;
  net_micros: number;
  avg_price_micros: number;
  net_avg_price_micros: number;
  legs: Leg[];
  venues: VenueQuote[];
  skipped: Skip[];
  warnings: string[];
}

// Exact rationals over BigInt, the denominator always positive.
interface Rat {
  num: bigint;
  den: bigint;
}

function rat(num: bigint, den: bigint): Rat {
  return den < 0n ? { num: -num, den: -den } : { num, den };
}

function addRat(a: Rat, b: Rat): Rat {
  return rat(a.num * b.den + b.num * a.den, a.den * b.den);
}

function subRat(a: Rat, b: Rat): Rat {
  return rat(a.num * b.den - b.num * a.den, a.den * b.den);
}

function cmpRat(a: Rat, b: Rat): number {
  const l = a.num * b.den;
  const r = b.num * a.den;
  return l < r ? -1 : l > r ? 1 : 0;
}

/** Floor division and remainder for a positive divisor (Go's DivMod, Python's divmod). */
function divmod(num: bigint, den: bigint): [bigint, bigint] {
  let q = num / den;
  let r = num % den;
  if (r < 0n) {
    q -= 1n;
    r += den;
  }
  return [q, r];
}

function divRound(num: bigint, den: bigint, up: boolean): bigint {
  const [q, r] = divmod(num, den);
  return up && r !== 0n ? q + 1n : q;
}

function safe(v: bigint, what: string): number {
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new InvalidQuoteInputError(`${what} ${v} is past the safe integer range`);
  return n;
}

function int(v: number, what: string): bigint {
  if (!Number.isSafeInteger(v)) throw new InvalidQuoteInputError(`${what} ${v} is not a safe integer`);
  return BigInt(v);
}

// The fee formulas: fees.ts, the one port of tape's internal/fees that the
// backtest uses too, at 6 decimals (micro-contracts and micro-dollars). Its
// FeeError is this module's InvalidQuoteInputError.

const MICRO_DECIMALS = 6;

/** fee's terms as fees.ts reads them, each parameter a safe integer. */
function termsOf(fee: FeeSchedule): FeeTerms {
  const takerParams: Record<string, bigint> = {};
  for (const [k, v] of Object.entries(fee.taker_params ?? {})) takerParams[k] = int(v, k);
  const min = fee.min_fee_micros;
  return { formula: fee.formula, rounding: fee.rounding, takerParams, minFeeMicros: min === undefined || min === null ? null : int(min, "min_fee_micros") };
}

function asQuoteError<T>(run: () => T): T {
  try {
    return run();
  } catch (err) {
    if (err instanceof FeeError) throw new InvalidQuoteInputError(err.message);
    throw err;
  }
}

function checkFeeInputs(size: bigint, notional: bigint): void {
  if (size <= 0n) throw new InvalidQuoteInputError("a fee needs a positive size");
  if (notional < 0n || notional > size) throw new InvalidQuoteInputError("a fee's notional is out of range");
}

/** The taker fee of fee's formula for size micro-contracts against notional micro-dollars, exact, before rounding and any minimum. */
function exactTakerFee(fee: FeeSchedule, size: bigint, notional: bigint): Rat {
  checkFeeInputs(size, notional);
  return asQuoteError(() => {
    const f = exactFee(fee.formula, termsOf(fee).takerParams, size, notional);
    return rat(f.n, f.d);
  });
}

/** The taker fee in micro-dollars: the exact fee rounded by the row to its round_step_micros (1 when absent), then raised to min_fee_micros when it is positive and below it. */
function computeTakerFee(fee: FeeSchedule, size: bigint, notional: bigint): bigint {
  checkFeeInputs(size, notional);
  return asQuoteError(() => takerFeeOf(termsOf(fee), size, notional, MICRO_DECIMALS));
}

/** The taker fee in micro-dollars for size micro-contracts against notional micro-dollars, as tape's fees.ComputeTakerFee at 6 decimals. */
export function takerFeeMicros(fee: FeeSchedule, size: number, notional: number): number {
  return safe(computeTakerFee(fee, int(size, "size"), int(notional, "notional")), "fee");
}

interface BigLevel {
  price: bigint;
  size: bigint;
}

interface Quotable {
  m: QuoteMember;
  levels: BigLevel[];
  depth: bigint;
  fee: FeeSchedule | null;
  minSize: bigint;
  step: bigint;
}

interface BigLeg {
  venue: string;
  market_id: string;
  token_id: string;
  size: bigint;
  notional: bigint;
  fee: bigint;
  net: bigint;
  fee_status: string;
}

function validate(q: QuoteInput): void {
  if (q.side !== "buy" && q.side !== "sell") throw new InvalidQuoteInputError(`side ${JSON.stringify(q.side)} is neither buy nor sell`);
  if (!(q.size_micro > 0)) throw new InvalidQuoteInputError(`size ${q.size_micro} is not positive`);
  int(q.size_micro, "size");
  for (const m of q.members) {
    if (m.fee_status === "ok") {
      if (!m.fee) throw new InvalidQuoteInputError(`${m.venue}: fee status ok with no fee row`);
    } else if (m.fee_status !== "no_row" && m.fee_status !== "masked" && m.fee_status !== "blocked") {
      throw new InvalidQuoteInputError(`${m.venue}: fee status ${JSON.stringify(m.fee_status)}`);
    }
    if (m.fee_per !== "order" && m.fee_per !== "level") throw new InvalidQuoteInputError(`${m.venue}: fee basis ${JSON.stringify(m.fee_per)}`);
    const b = m.book;
    if (!b) continue;
    if ((b.min_size_micro ?? 0) < 0 || (b.size_step_micro ?? 0) < 0) throw new InvalidQuoteInputError(`${m.venue}: a negative minimum or step`);
    for (const l of b.levels ?? []) {
      if (l.price_micros < 0 || l.price_micros > MICRO || !(l.size_micro > 0)) throw new InvalidQuoteInputError(`${m.venue}: level ${l.size_micro} at ${l.price_micros}`);
      int(l.price_micros, "price");
      int(l.size_micro, "size");
    }
  }
}

function fit(m: Quotable, size: bigint): bigint {
  let q = size;
  if (m.step > 1n) q -= q % m.step;
  return q < m.minSize ? 0n : q;
}

function perContract(amount: bigint, size: bigint, side: string): bigint {
  if (size === 0n) return 0n;
  return divRound(amount * MICRO_N, size, side === "buy");
}

function walk(m: Quotable, size: bigint, side: string): BigLeg {
  const leg: BigLeg = { venue: m.m.venue, market_id: m.m.market_id, token_id: m.m.token_id, size, notional: 0n, fee: 0n, net: 0n, fee_status: m.m.fee_status };
  if (size === 0n) return leg;
  const takes: Array<[bigint, bigint]> = [];
  let left = size;
  for (const l of m.levels) {
    if (left === 0n) break;
    const t = left < l.size ? left : l.size;
    takes.push([t, l.price]);
    left -= t;
  }
  const up = side === "buy";
  leg.notional = divRound(
    takes.reduce((s, [t, p]) => s + t * p, 0n),
    MICRO_N,
    up,
  );
  if (m.fee) {
    if (m.m.fee_per === "order") {
      leg.fee = computeTakerFee(m.fee, size, leg.notional);
    } else {
      for (const [t, p] of takes) leg.fee += computeTakerFee(m.fee, t, divRound(t * p, MICRO_N, up));
    }
  }
  leg.net = up ? leg.notional + leg.fee : leg.notional - leg.fee;
  return leg;
}

function rank(quotable: Quotable[], excluded: Set<number>, q: QuoteInput): bigint[] {
  const buy = q.side === "buy";
  const ranked: Array<{ key: Rat; i: number; seq: number; level: BigLevel }> = [];
  quotable.forEach((m, i) => {
    if (excluded.has(i)) return;
    for (const l of m.levels) {
      let key = rat(l.price, 1n);
      if (m.fee) {
        const f = exactTakerFee(m.fee, MICRO_N, l.price);
        key = buy ? addRat(key, f) : subRat(key, f);
      }
      ranked.push({ key, i, seq: ranked.length, level: l });
    }
  });
  // Best net first; ties to the earlier member, then the better price, then
  // the order the levels were taken in (a stable sort, as in Go).
  ranked.sort((a, b) => {
    let c = cmpRat(a.key, b.key);
    if (!buy) c = -c;
    if (c !== 0) return c;
    if (a.i !== b.i) return a.i - b.i;
    if (a.level.price !== b.level.price) return (a.level.price < b.level.price ? -1 : 1) * (buy ? 1 : -1);
    return a.seq - b.seq;
  });
  const alloc = quotable.map(() => 0n);
  let left = BigInt(q.size_micro);
  for (const r of ranked) {
    if (left === 0n) break;
    const t = left < r.level.size ? left : r.level.size;
    alloc[r.i] = (alloc[r.i] ?? 0n) + t;
    left -= t;
  }
  return alloc;
}

function splitPlan(quotable: Quotable[], q: QuoteInput): BigLeg[] {
  const excluded = new Set<number>();
  for (let n = 0; n < quotable.length; n++) {
    const alloc = rank(quotable, excluded, q);
    let again = false;
    alloc.forEach((a, i) => {
      if (a > 0n && fit(quotable[i] as Quotable, a) === 0n) {
        excluded.add(i);
        again = true;
      }
    });
    if (again) continue;
    const legs: BigLeg[] = [];
    alloc.forEach((a, i) => {
      const m = quotable[i] as Quotable;
      const share = fit(m, a);
      if (share > 0n) legs.push(walk(m, share, q.side));
    });
    return legs;
  }
  return [];
}

function bestPlan(plans: BigLeg[][], side: string): BigLeg[] | null {
  let best: BigLeg[] | null = null;
  let bestFilled = 0n;
  let bestNet = 0n;
  for (const p of plans) {
    const filled = p.reduce((s, l) => s + l.size, 0n);
    const net = p.reduce((s, l) => s + l.net, 0n);
    if (filled === 0n) continue;
    let better = best === null || filled > bestFilled;
    if (!better && filled === bestFilled) {
      if ((side === "buy" && net < bestNet) || (side === "sell" && net > bestNet)) better = true;
      else if (net === bestNet) better = p.length < (best?.length ?? 0);
    }
    if (better) {
      best = p;
      bestFilled = filled;
      bestNet = net;
    }
  }
  return best;
}

function legOut(l: BigLeg, side: string): Leg {
  return {
    venue: l.venue,
    market_id: l.market_id,
    token_id: l.token_id,
    size_micro: safe(l.size, "size"),
    notional_micros: safe(l.notional, "notional"),
    fee_micros: safe(l.fee, "fee"),
    net_micros: safe(l.net, "net"),
    avg_price_micros: safe(perContract(l.notional, l.size, side), "price"),
    net_avg_price_micros: safe(perContract(l.net, l.size, side), "price"),
    fee_status: l.fee_status,
  };
}

/**
 * The best plan for q, as tape's internal/quote.Quote computes it:
 *
 * 1. A side other than buy or sell, a size of 0 or less, a level priced
 *    outside 0 to 1,000,000 or sized 0 or less, or a member with an unknown
 *    fee status or basis throws InvalidQuoteInputError.
 * 2. resolution_equal false throws RuleMismatchError with the rule note,
 *    unless allow_rule_mismatch; then the result warns.
 * 3. A blocked member is skipped, and so is one with no book
 *    (venue_unreachable, with its reason); none left and one unreachable
 *    throws VenueUnreachableError naming each.
 * 4. Each leg's notional is the exact sum of size x price rounded once (up
 *    for a buy, down for a sell); its fee is the row's on the leg's totals
 *    (fee_per order) or on each level's fill (level). A fee status other than
 *    ok has no fee to count: unknown, never zero. When a member whose fee is
 *    known can fill some of the size alone, a fee-unknown member is left out
 *    of the split and the best plan (a price before fees is never compared
 *    with one after them), still quoted alone in venues before fees, and
 *    warns fee_unknown; otherwise the members are compared before fees and
 *    the warning says no fee is counted.
 * 5. Each member alone fills the size or its depth, cut to its size step,
 *    nothing under its minimum; every reachable member is in venues.
 * 6. The split ranks every level by price plus the exact fee of one contract
 *    (minus it for a sell), takes them in order, cuts each share to its step
 *    and leaves out a member under its minimum.
 * 7. The best plan fills the most, then nets the least (buy) or the most
 *    (sell), then has the fewer legs; a partial fill warns.
 */
export function computeQuote(q: QuoteInput): QuoteResult {
  validate(q);
  if (!q.resolution_equal && !q.allow_rule_mismatch) throw new RuleMismatchError(q.rule_note);
  const res: QuoteResult = {
    event_id: q.event_id,
    side: q.side,
    size_micro: q.size_micro,
    plan: "none",
    filled_micro: 0,
    notional_micros: 0,
    fee_micros: 0,
    net_micros: 0,
    avg_price_micros: 0,
    net_avg_price_micros: 0,
    legs: [],
    venues: [],
    skipped: [],
    warnings: [],
  };
  if (!q.resolution_equal) res.warnings.push(`rule_mismatch: ${q.rule_note}`);
  const quotable: Quotable[] = [];
  const unreachable: string[] = [];
  for (const m of q.members) {
    if (m.blocked || m.fee_status === "blocked") {
      res.skipped.push({ venue: m.venue, market_id: m.market_id, reason: "blocked" });
    } else if (!m.book) {
      const skip: Skip = { venue: m.venue, market_id: m.market_id, reason: "venue_unreachable" };
      if (m.unreachable) skip.detail = m.unreachable;
      res.skipped.push(skip);
      unreachable.push(m.unreachable ? `${m.venue} (${m.unreachable})` : m.venue);
    } else {
      const buy = q.side === "buy";
      // A stable sort: equal prices keep their order.
      const levels = (m.book.levels ?? [])
        .map((l) => ({ price: BigInt(l.price_micros), size: BigInt(l.size_micro) }))
        .sort((a, b) => (a.price === b.price ? 0 : (a.price < b.price ? -1 : 1) * (buy ? 1 : -1)));
      const fee = m.fee_status === "ok" ? (m.fee ?? null) : null;
      quotable.push({
        m,
        levels,
        depth: levels.reduce((s, l) => s + l.size, 0n),
        fee,
        minSize: BigInt(m.book.min_size_micro ?? 0),
        step: BigInt(m.book.size_step_micro ?? 0),
      });
    }
  }
  if (quotable.length === 0) {
    if (unreachable.length > 0) throw new VenueUnreachableError(unreachable.join("; "));
    return res;
  }
  const size = BigInt(q.size_micro);
  // A fee is compared only with fees: when a member whose fee is known can
  // fill some of the size alone, the plans leave out the members whose fee is
  // unknown (step 4).
  const feeKnown = quotable.some((m) => m.fee !== null && fit(m, size < m.depth ? size : m.depth) > 0n);
  const planned: Quotable[] = [];
  const plans: BigLeg[][] = [];
  let leftOut = false;
  for (const m of quotable) {
    const alloc = fit(m, size < m.depth ? size : m.depth);
    const leg = walk(m, alloc, q.side);
    res.venues.push({ depth_micro: safe(m.depth, "depth"), ...legOut(leg, q.side) });
    if (m.fee === null && feeKnown) {
      res.warnings.push(`fee_unknown: ${m.m.venue} (${m.m.fee_status}): its fee is unknown, so it is left out of the plan; venues shows it alone, before fees`);
      // The partial line names the venues left out only when one of them
      // could have filled some of the size.
      if (alloc > 0n) leftOut = true;
      continue;
    }
    if (m.fee === null) res.warnings.push(`fee_unknown: ${m.m.venue} (${m.m.fee_status}): its fee is not counted`);
    planned.push(m);
    if (alloc > 0n) plans.push([leg]);
  }
  const split = splitPlan(planned, q);
  if (split.length > 1) plans.push(split);
  const best = bestPlan(plans, q.side);
  if (!best) {
    res.warnings.push(`partial: the books hold 0 of ${q.size_micro} micro-contracts on this side`);
    return res;
  }
  let filled = 0n;
  let notional = 0n;
  let fee = 0n;
  let net = 0n;
  for (const l of best) {
    filled += l.size;
    notional += l.notional;
    fee += l.fee;
    net += l.net;
  }
  res.legs = best.map((l) => legOut(l, q.side));
  res.filled_micro = safe(filled, "size");
  res.notional_micros = safe(notional, "notional");
  res.fee_micros = safe(fee, "fee");
  res.net_micros = safe(net, "net");
  res.avg_price_micros = safe(perContract(notional, filled, q.side), "price");
  res.net_avg_price_micros = safe(perContract(net, filled, q.side), "price");
  res.plan = best.length > 1 ? "split" : "venue";
  if (filled < size && leftOut) {
    res.warnings.push(`partial: the plan fills ${filled} of ${q.size_micro} micro-contracts on this side, without the venues whose fee is unknown`);
  } else if (filled < size) {
    res.warnings.push(`partial: the books hold ${filled} of ${q.size_micro} micro-contracts on this side`);
  }
  return res;
}
