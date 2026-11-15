/**
 * Fee-aware P&L for a list of trades the caller supplies, over the history
 * Skewtape records (story E4).
 *
 * This is arithmetic on history. Each trade is priced at its own price, or at
 * the last recorded fill or candle at or before its time; the fee the schedule
 * in force charges is taken off; every position is then valued at the outcome
 * its market resolved to, or, still open, at the last recorded price at or
 * before asOf. Nothing is read from after asOf. It forecasts nothing, suggests
 * no trade and optimises nothing: the result is what these trades come to on
 * the record, before and after fees.
 *
 * Amounts are exact bigints in raw units (a position's at its fill decimals,
 * totals at the largest decimals among the positions); prices are exact
 * fractions, shown as decimal strings when they end. conformance/backtest.json
 * pins the arithmetic, and the Python and TypeScript SDKs pass the same vectors.
 *
 *     import { runBacktest } from "skewtape";
 *     const result = runBacktest(trades, { asOf, fees, markets, resolutions, fills });
 *     console.log(result.totals.pnl_raw, result.totals.fees_raw);
 *
 * sk.backtest(trades) fetches the fees, markets, resolutions and price history
 * for the trades first, then runs the same function.
 */

import { SkewtapeError, type ErrorFields } from "./errors.js";
import { Rat, fractionStr, isoMicros, parseInt64, parseMicros, parseRat, roundHalfUp } from "./exact.js";
import { COLLATERAL_MICROS_DECIMALS, feeRowOf, makerFeeRaw, selectFeeRow, takerFeeRaw, type FeeRow, type FeeRowInput } from "./fees.js";

export const CANDLE_MICROS: Record<string, bigint> = { "1m": 60_000_000n, "1h": 3_600_000_000n, "1d": 86_400_000_000n };

/** A backtest that cannot run as asked; code says why: bad_trade, after_as_of, price_missing, fee_row_missing, decimals_mismatch. */
export class BacktestError extends SkewtapeError {
  constructor(message: string, code: string, fields: ErrorFields = {}) {
    super(message, { ...fields, code });
  }
}

/**
 * One trade to replay. side is buy or sell (of token_id), role taker (the
 * default) or maker. The size is size (shares, a decimal) or size_raw (raw
 * units at decimals); the price is price (0 to 1), or notional_raw (raw
 * units, exact), or neither, and then the history prices it. decimals and
 * fee_category default to the history's and the market's.
 */
export interface Trade {
  venue: string;
  market_id: string;
  token_id: string;
  side: "buy" | "sell" | string;
  ts: Date | string;
  size?: string | number | bigint;
  size_raw?: number | bigint | string;
  price?: string | number;
  notional_raw?: number | bigint | string;
  role?: "taker" | "maker" | string;
  decimals?: number;
  fee_category?: string;
}

const TRADE_FIELDS = new Set(["venue", "market_id", "token_id", "side", "ts", "size", "size_raw", "price", "notional_raw", "role", "decimals", "fee_category"]);

type Row = Record<string, unknown>;
type Key = string;

function keyOf(venue: string, marketId: string, tokenId: string): Key {
  return JSON.stringify([venue, marketId, tokenId]);
}

function wrap<T>(run: () => T): T {
  try {
    return run();
  } catch (err) {
    if (err instanceof BacktestError) throw err;
    if (err instanceof SkewtapeError) throw new BacktestError(err.message, "bad_trade");
    throw err;
  }
}

interface Price {
  at: bigint;
  price: Rat;
  decimals: number | null;
  source: "fill" | "candle";
}

function optMicros(v: unknown): bigint | null {
  if (v === null || v === undefined || v === "") return null;
  return wrap(() => parseMicros(v, "time"));
}

function lastAtOrBefore(rows: Price[] | undefined, t: bigint): Price | undefined {
  if (!rows || rows.length === 0) return undefined;
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rows[mid]!.at <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo ? rows[lo - 1] : undefined;
}

/** One trade as replayed: size, notional and fee in raw units at decimals, the price and its source, the fee row used, the cash it moved. */
export interface TradeResult {
  index: number;
  venue: string;
  market_id: string;
  token_id: string;
  side: string;
  role: string;
  ts: string;
  decimals: number;
  size_raw: bigint;
  notional_raw: bigint;
  price: string;
  price_source: "given" | "notional" | "fill" | "candle";
  fee_raw: bigint;
  fee_category: string | null;
  fee_row_effective_from: string | null;
  cash_raw: bigint;
}

/** One (venue, market, token) position and its value at asOf; value_raw and pnl_raw are null when nothing values it. */
export interface PositionResult {
  venue: string;
  market_id: string;
  token_id: string;
  decimals: number;
  shares_raw: bigint;
  bought_raw: bigint;
  sold_raw: bigint;
  fees_raw: bigint;
  cash_raw: bigint;
  status: "resolved" | "voided" | "open";
  outcome: string | null;
  payout: string | null;
  mark_price: string | null;
  value_raw: bigint | null;
  value_source: "resolution" | "void_payout" | "mark" | null;
  pnl_raw: bigint | null;
  pnl_before_fees_raw: bigint | null;
}

/** Every valued position summed at decimals; fees_raw is their fees (the fee impact), fees_paid_raw every trade's. */
export interface Totals {
  decimals: number;
  pnl_raw: bigint;
  pnl_before_fees_raw: bigint;
  fees_raw: bigint;
  fees_paid_raw: bigint;
  realized_pnl_raw: bigint;
  unrealized_pnl_raw: bigint;
  complete: boolean;
}

/** fee_row_missing, oversold, trade_after_resolution, outcome_unmatched, voided_unsettled or no_mark, with a sentence. */
export interface BacktestWarning {
  code: string;
  message: string;
  trade: number | null;
  position: [string, string, string] | null;
}

export interface BacktestResult {
  as_of: string;
  trades: TradeResult[];
  positions: PositionResult[];
  totals: Totals;
  warnings: BacktestWarning[];
}

export interface BacktestOptions {
  asOf: Date | string;
  fees: Iterable<FeeRowInput>;
  markets?: Iterable<Row>;
  resolutions?: Iterable<Row>;
  fills?: Iterable<Row>;
  candles?: Iterable<Row>;
  /** Fills or candles first when both price a time. fills by default. */
  prefer?: "fills" | "candles";
  /** A decimal per share that settles a voided market; without it a voided position stays unvalued. */
  voidPayout?: string | number;
  /** error (the default) refuses a trade no fee row covers; zero counts its fee as zero and warns. */
  onMissingFee?: "error" | "zero";
}

/**
 * Replay trades over the history given and value every position at asOf. See
 * the module comment; the arithmetic is the Python SDK's, vector for vector.
 */
export function runBacktest(trades: Iterable<Trade | Row>, options: BacktestOptions): BacktestResult {
  const asOf = wrap(() => parseMicros(options.asOf, "as_of"));
  const prefer = options.prefer ?? "fills";
  if (prefer !== "fills" && prefer !== "candles") throw new BacktestError(`prefer is fills or candles, not ${String(prefer)}`, "bad_trade");
  const onMissingFee = options.onMissingFee ?? "error";
  if (onMissingFee !== "error" && onMissingFee !== "zero") throw new BacktestError(`onMissingFee is error or zero, not ${String(onMissingFee)}`, "bad_trade");
  const voidPayout = options.voidPayout === undefined || options.voidPayout === null ? null : wrap(() => parseRat(options.voidPayout, "void_payout"));
  if (voidPayout && (voidPayout.n < 0n || voidPayout.cmp(new Rat(1n)) > 0)) throw new BacktestError("void_payout is between 0 and 1", "bad_trade");

  const feeRows: FeeRow[] = wrap(() => [...options.fees].map(feeRowOf));
  const marketBy = new Map<string, Row>();
  for (const m of options.markets ?? []) marketBy.set(JSON.stringify([String(m.venue), String(m.market_id)]), m);
  const resBy = new Map<string, Row[]>();
  for (const r of options.resolutions ?? []) {
    const k = JSON.stringify([String(r.venue), String(r.market_id)]);
    resBy.set(k, [...(resBy.get(k) ?? []), r]);
  }
  const byFill = new Map<Key, Price[]>();
  for (const f of options.fills ?? []) {
    if (f.blocked === true) continue;
    if (f.size_raw === undefined || f.size_raw === null || f.notional_raw === undefined || f.notional_raw === null) continue;
    const size = wrap(() => parseInt64(f.size_raw, "fill size_raw"));
    const notional = wrap(() => parseInt64(f.notional_raw, "fill notional_raw"));
    if (size <= 0n) continue;
    const k = keyOf(String(f.venue), String(f.market_id), String(f.token_id));
    byFill.set(k, [...(byFill.get(k) ?? []), { at: wrap(() => parseMicros(f.ts, "fill ts")), price: new Rat(notional, size), decimals: typeof f.decimals === "number" ? f.decimals : null, source: "fill" }]);
  }
  const byCandle = new Map<Key, Price[]>();
  for (const c of options.candles ?? []) {
    const len = CANDLE_MICROS[String(c.res)];
    if (len === undefined || c.close === null || c.close === undefined) continue;
    const k = keyOf(String(c.venue), String(c.market_id), String(c.token_id));
    const end = wrap(() => parseMicros(c.ts, "candle ts")) + len;
    byCandle.set(k, [...(byCandle.get(k) ?? []), { at: end, price: wrap(() => parseRat(c.close, "candle close")), decimals: typeof c.decimals === "number" ? c.decimals : null, source: "candle" }]);
  }
  for (const table of [byFill, byCandle]) for (const rows of table.values()) rows.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));

  const historyPrice = (k: Key, t: bigint): Price | undefined => {
    const [first, second] = prefer === "fills" ? [byFill, byCandle] : [byCandle, byFill];
    return lastAtOrBefore(first.get(k), t) ?? lastAtOrBefore(second.get(k), t);
  };
  const anyDecimals = (k: Key): number | null => {
    for (const table of [byFill, byCandle]) for (const p of table.get(k) ?? []) if (p.decimals !== null) return p.decimals;
    return null;
  };

  const parsed: Array<{ i: number; t: Trade; ts: bigint }> = [];
  let i = 0;
  for (const raw of trades) {
    const t = raw as Trade;
    const unknown = Object.keys(t).filter((k) => !TRADE_FIELDS.has(k));
    if (unknown.length) throw new BacktestError(`a trade has unknown fields ${JSON.stringify(unknown.sort())}`, "bad_trade");
    const missing = ["venue", "market_id", "token_id", "side", "ts"].filter((k) => (t as unknown as Row)[k] === undefined || (t as unknown as Row)[k] === null || (t as unknown as Row)[k] === "");
    if (missing.length) throw new BacktestError(`a trade needs ${JSON.stringify(missing)}`, "bad_trade");
    if (t.side !== "buy" && t.side !== "sell") throw new BacktestError(`trade ${i}: side is buy or sell, not ${t.side}`, "bad_trade");
    const role = t.role ?? "taker";
    if (role !== "taker" && role !== "maker") throw new BacktestError(`trade ${i}: role is taker or maker, not ${role}`, "bad_trade");
    if ((t.size === undefined || t.size === null) === (t.size_raw === undefined || t.size_raw === null)) throw new BacktestError(`trade ${i}: give size or size_raw, one of them`, "bad_trade");
    if (t.price !== undefined && t.price !== null && t.notional_raw !== undefined && t.notional_raw !== null) throw new BacktestError(`trade ${i}: give price or notional_raw, not both`, "bad_trade");
    const at = i;
    parsed.push({ i, t, ts: wrap(() => parseMicros(t.ts, `trade ${at} ts`)) });
    i++;
  }
  parsed.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.i - b.i));

  const warnings: BacktestWarning[] = [];
  const missingFee: number[] = [];
  const withheld: number[] = [];
  const results: TradeResult[] = [];
  const positions = new Map<Key, { venue: string; market_id: string; token_id: string; decimals: number; shares: bigint; bought: bigint; sold: bigint; fees: bigint; cash: bigint }>();
  for (const { i: idx, t, ts } of parsed) {
    if (ts > asOf) throw new BacktestError(`trade ${idx} at ${isoMicros(ts)} is after as_of ${isoMicros(asOf)}`, "after_as_of");
    const role = t.role ?? "taker";
    const k = keyOf(t.venue, t.market_id, t.token_id);
    const hasPrice = t.price !== undefined && t.price !== null;
    const hasNotional = t.notional_raw !== undefined && t.notional_raw !== null;
    let hist: Price | undefined;
    if (!hasPrice && !hasNotional) {
      hist = historyPrice(k, ts);
      if (!hist) throw new BacktestError(`trade ${idx}: no price given and no fill or candle of ${t.venue} ${t.market_id} ${t.token_id} at or before ${isoMicros(ts)}`, "price_missing");
    }
    const decimals = t.decimals ?? (hist && hist.decimals !== null ? hist.decimals : anyDecimals(k)) ?? COLLATERAL_MICROS_DECIMALS;
    let sizeRaw: bigint;
    if (t.size_raw !== undefined && t.size_raw !== null) {
      sizeRaw = wrap(() => parseInt64(t.size_raw, `trade ${idx} size_raw`));
    } else {
      const shares = wrap(() => parseRat(t.size, `trade ${idx} size`)).mul(new Rat(10n ** BigInt(decimals)));
      if (!shares.isInt()) throw new BacktestError(`trade ${idx}: size ${String(t.size)} has more places than ${decimals} decimals hold`, "bad_trade");
      sizeRaw = shares.n;
    }
    if (sizeRaw <= 0n) throw new BacktestError(`trade ${idx}: the size must be positive`, "bad_trade");
    let notionalRaw: bigint;
    let price: Rat;
    let source: TradeResult["price_source"];
    if (hasNotional) {
      notionalRaw = wrap(() => parseInt64(t.notional_raw, `trade ${idx} notional_raw`));
      price = new Rat(notionalRaw, sizeRaw);
      source = "notional";
    } else {
      price = hasPrice ? wrap(() => parseRat(t.price, `trade ${idx} price`)) : hist!.price;
      source = hasPrice ? "given" : hist!.source;
      notionalRaw = roundHalfUp(price.mul(new Rat(sizeRaw)));
    }
    if (notionalRaw < 0n || notionalRaw > sizeRaw || price.n < 0n || price.cmp(new Rat(1n)) > 0) throw new BacktestError(`trade ${idx}: the price must be between 0 and 1`, "bad_trade");

    const market = marketBy.get(JSON.stringify([t.venue, t.market_id]));
    const category = t.fee_category !== undefined && t.fee_category !== null ? t.fee_category : market ? ((market.fee_category as string | null | undefined) ?? null) : null;
    const row = selectFeeRow(feeRows, t.venue, category, ts);
    let fee: bigint;
    if (!row) {
      if (onMissingFee === "error") {
        missingFee.push(idx);
        if (category === null && market && market.blocked === true) withheld.push(idx);
        continue;
      }
      fee = 0n;
      warnings.push({ code: "fee_row_missing", message: `no fee row covers ${t.venue} category ${category} at ${isoMicros(ts)}: its fee is counted as zero`, trade: idx, position: null });
    } else {
      fee = wrap(() => (role === "taker" ? takerFeeRaw : makerFeeRaw)(row, sizeRaw, notionalRaw, decimals));
    }
    let pos = positions.get(k);
    if (!pos) {
      pos = { venue: t.venue, market_id: t.market_id, token_id: t.token_id, decimals, shares: 0n, bought: 0n, sold: 0n, fees: 0n, cash: 0n };
      positions.set(k, pos);
    }
    if (pos.decimals !== decimals) throw new BacktestError(`trade ${idx}: ${decimals} decimals, where this position's other trades have ${pos.decimals}`, "decimals_mismatch");
    let cash: bigint;
    if (t.side === "buy") {
      cash = -notionalRaw - fee;
      pos.shares += sizeRaw;
      pos.bought += notionalRaw;
    } else {
      cash = notionalRaw - fee;
      pos.shares -= sizeRaw;
      pos.sold += notionalRaw;
      if (pos.shares < 0n) warnings.push({ code: "oversold", message: `trade ${idx} sells more ${t.token_id} than the trades before it bought`, trade: idx, position: null });
    }
    pos.fees += fee;
    pos.cash += cash;
    const state = resolutionState(resBy.get(JSON.stringify([t.venue, t.market_id])) ?? [], ts);
    if (state && (state.event_type === "resolved" || state.event_type === "voided")) {
      warnings.push({ code: "trade_after_resolution", message: `trade ${idx} is after its market's ${String(state.event_type)} event`, trade: idx, position: null });
    }
    results.push({
      index: idx,
      venue: t.venue,
      market_id: t.market_id,
      token_id: t.token_id,
      side: t.side,
      role,
      ts: isoMicros(ts),
      decimals,
      size_raw: sizeRaw,
      notional_raw: notionalRaw,
      price: fractionStr(price),
      price_source: source,
      fee_raw: fee,
      fee_category: row ? row.category : null,
      fee_row_effective_from: row ? isoMicros(row.effectiveFrom) : null,
      cash_raw: cash,
    });
  }
  if (missingFee.length) {
    const why = withheld.length ? ` (the data policy withholds the fee_category of the markets of trades ${JSON.stringify(withheld)})` : "";
    throw new BacktestError(`no fee row covers trades ${JSON.stringify(missingFee)}${why}: pass fee_category on the trade, the fee rows that apply, or onMissingFee "zero"`, "fee_row_missing");
  }

  const outPositions: PositionResult[] = [];
  for (const [k, pos] of positions) {
    const market = marketBy.get(JSON.stringify([pos.venue, pos.market_id]));
    const state = resolutionState(resBy.get(JSON.stringify([pos.venue, pos.market_id])) ?? [], asOf);
    const event = state ? String(state.event_type) : null;
    let status: PositionResult["status"] = "open";
    let outcome: string | null = null;
    let payout: Rat | null = null;
    let mark: Rat | null = null;
    let valueSource: PositionResult["value_source"] = null;
    let value: bigint | null = null;
    const tuple: [string, string, string] = [pos.venue, pos.market_id, pos.token_id];
    if (event === "resolved" && state!.outcome !== null && state!.outcome !== undefined) {
      outcome = String(state!.outcome);
      const token = tokenForOutcome(outcome, market, pos.token_id);
      if (token === null) {
        status = "resolved";
        warnings.push({ code: "outcome_unmatched", message: `${pos.venue} ${pos.market_id} resolved to ${outcome}, which no outcome of the market names: pass the market`, trade: null, position: tuple });
      } else {
        status = "resolved";
        payout = new Rat(token === pos.token_id ? 1n : 0n);
        valueSource = "resolution";
      }
    } else if (event === "voided") {
      status = "voided";
      if (voidPayout === null) {
        warnings.push({ code: "voided_unsettled", message: `${pos.venue} ${pos.market_id} was voided: pass void_payout to value it`, trade: null, position: tuple });
      } else {
        payout = voidPayout;
        valueSource = "void_payout";
      }
    }
    if (payout !== null) {
      value = roundHalfUp(payout.mul(new Rat(pos.shares)));
    } else if (status === "open") {
      const hist = historyPrice(k, asOf);
      if (!hist) {
        warnings.push({ code: "no_mark", message: `no fill or candle of ${pos.venue} ${pos.market_id} ${pos.token_id} at or before as_of values this open position`, trade: null, position: tuple });
      } else {
        mark = hist.price;
        valueSource = "mark";
        value = roundHalfUp(mark.mul(new Rat(pos.shares)));
      }
    }
    const pnl = value === null ? null : pos.cash + value;
    outPositions.push({
      venue: pos.venue,
      market_id: pos.market_id,
      token_id: pos.token_id,
      decimals: pos.decimals,
      shares_raw: pos.shares,
      bought_raw: pos.bought,
      sold_raw: pos.sold,
      fees_raw: pos.fees,
      cash_raw: pos.cash,
      status,
      outcome,
      payout: payout === null ? null : fractionStr(payout),
      mark_price: mark === null ? null : fractionStr(mark),
      value_raw: value,
      value_source: valueSource,
      pnl_raw: pnl,
      pnl_before_fees_raw: pnl === null ? null : pnl + pos.fees,
    });
  }

  const top = outPositions.reduce((m, p) => Math.max(m, p.decimals), outPositions.length ? 0 : COLLATERAL_MICROS_DECIMALS);
  const scaled = (p: PositionResult, v: bigint): bigint => v * 10n ** BigInt(top - p.decimals);
  const valued = outPositions.filter((p) => p.pnl_raw !== null);
  const sum = (ps: PositionResult[], f: (p: PositionResult) => bigint): bigint => ps.reduce((s, p) => s + scaled(p, f(p)), 0n);
  const totals: Totals = {
    decimals: top,
    pnl_raw: sum(valued, (p) => p.pnl_raw!),
    pnl_before_fees_raw: sum(valued, (p) => p.pnl_before_fees_raw!),
    fees_raw: sum(valued, (p) => p.fees_raw),
    fees_paid_raw: sum(outPositions, (p) => p.fees_raw),
    realized_pnl_raw: sum(valued.filter((p) => p.value_source !== "mark"), (p) => p.pnl_raw!),
    unrealized_pnl_raw: sum(valued.filter((p) => p.value_source === "mark"), (p) => p.pnl_raw!),
    complete: valued.length === outPositions.length,
  };
  results.sort((a, b) => a.index - b.index);
  return { as_of: isoMicros(asOf), trades: results, positions: outPositions, totals, warnings };
}

/** The market's resolution event in force at t: the highest seq whose time (resolved_at, else created_at) is at or before t. */
function resolutionState(rows: Row[], t: bigint): Row | undefined {
  let best: Row | undefined;
  let bestSeq = -Infinity;
  for (const r of rows) {
    const at = optMicros(r.resolved_at) ?? optMicros(r.created_at);
    if (at === null || at > t) continue;
    const seq = Number(r.seq ?? 0);
    if (best === undefined || seq > bestSeq) {
      best = r;
      bestSeq = seq;
    }
  }
  return best;
}

/**
 * Whether a market's resolution events settle its positions at asOf, so they
 * need no mark: resolved to an outcome, or voided (valued by voidPayout, or
 * left unvalued with a warning). sk.backtest reads the asOf window only for
 * markets this is false for.
 */
export function settledAt(rows: Iterable<Row>, asOf: Date | string): boolean {
  const state = resolutionState([...rows], parseMicros(asOf, "asOf"));
  const event = state ? String(state.event_type) : null;
  return (event === "resolved" && state!.outcome !== null && state!.outcome !== undefined) || event === "voided";
}

/** The token an outcome names: a token_id of the market, else the one outcome whose label it is; with no market, only the position's own token. */
function tokenForOutcome(outcome: string, market: Row | undefined, tokenId: string): string | null {
  if (!market) return outcome === tokenId ? outcome : null;
  const outcomes = (market.outcomes as Array<{ token_id: unknown; label: unknown }> | undefined) ?? [];
  const tokens = outcomes.map((o) => String(o.token_id));
  if (tokens.includes(outcome)) return outcome;
  const labelled = outcomes.filter((o) => String(o.label) === outcome).map((o) => String(o.token_id));
  return labelled.length === 1 ? labelled[0]! : null;
}

/** A result with every bigint as a number, for JSON: the shape of the Python SDK's to_dict(). An amount past 2^53 stays a decimal string. */
export function backtestToJSON(result: BacktestResult): unknown {
  const conv = (v: unknown): unknown => {
    if (typeof v === "bigint") return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
    if (Array.isArray(v)) return v.map(conv);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, conv(x)]));
    return v;
  };
  return conv(result);
}
