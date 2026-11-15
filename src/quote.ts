/**
 * sk.quote(eventId, {outcome, side, size}): the best venue, or split across
 * venues, to take a size of one outcome of a matched event once each venue's
 * taker fee is counted. It places nothing.
 *
 * One call to Skewtape (GET /v1/quote-context/{event_id}, a metered data
 * call) gives the members, their tokens, outcome maps and fee rows; the books
 * are read from each venue, from this machine, with a plain fetch that never
 * carries the Skewtape key. A venue that cannot be reached is left out and
 * named (venue_unreachable); nothing routes around a block. The arithmetic is
 * quote-math.ts, which passes tape's conformance vectors.
 */

import type { components } from "./generated/schema.js";
import { Kalshi, KalshiError, type KalshiOrderbook } from "./kalshi.js";
import {
  InvalidQuoteInputError,
  MICRO,
  RuleMismatchError,
  computeQuote,
  type Book,
  type FeeSchedule,
  type QuoteMember,
  type QuoteResult,
} from "./quote-math.js";
import { VERSION } from "./version.js";

export type QuoteContext = components["schemas"]["QuoteContext"];
export type QuoteContextMember = components["schemas"]["QuoteContextMember"];

export const POLYMARKET_CLOB_URL = "https://clob.polymarket.com";
/** Kalshi's smallest count where a market allows fractions: 0.01 contracts. */
export const KALSHI_FRACTION_MICRO = 10_000;

/** A book reader could not read the book; message is the reason the quote names (venue_unreachable). */
export class BookUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BookUnavailable";
  }
}

/** What a book reader is asked for: the member's venue and market, the token of the outcome the quote takes, and the side (buy reads the asks, sell the bids). */
export interface BookRequest {
  venue: string;
  marketId: string;
  tokenId: string;
  side: "buy" | "sell";
}

/** Reads one book with fetchImpl, a plain fetch that carries no Skewtape key; throws BookUnavailable to leave the member out with a reason. */
export type BookReader = (request: BookRequest, fetchImpl: typeof fetch) => Promise<Book>;

export interface QuoteOptions {
  /** The event's outcome to take, as the members' outcome maps name it ("yes", "no", ...). */
  outcome: string;
  side: "buy" | "sell";
  /** Contracts, up to six decimals: a number or a decimal string. */
  size: number | string;
  /** Quote members that do not resolve alike, with a warning; refused by default. */
  allowRuleMismatch?: boolean;
  /** Readers by venue, used before the defaults (Polymarket's CLOB; Kalshi's public orderbook; kalshi_dflow through DFlow, not set up yet). */
  bookReaders?: Record<string, BookReader>;
  /** The fetch the books are read with; the global one by default. It must not carry the Skewtape key. */
  venueFetch?: typeof fetch;
}

/**
 * A decimal amount in millionths, exact when it has at most six decimals,
 * otherwise rounded up or down. Strings are parsed exactly; a number goes
 * through its shortest decimal form.
 */
export function micros(value: number | string, up = false): number {
  const text = typeof value === "number" ? numberText(value) : value.trim();
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) throw new Error(`not a number: ${JSON.stringify(value)}`);
  const negative = m[1] === "-";
  let digits = (m[2] ?? "") + (m[3] ?? "");
  // The decimal point sits after point digits; exp moves it.
  let point = (m[2] ?? "").length + Number(m[4] ?? 0) + 6;
  if (point < 0) {
    digits = "0".repeat(-point) + digits;
    point = 0;
  }
  digits = digits.padEnd(point, "0");
  const whole = BigInt(digits.slice(0, point) || "0");
  const rest = digits.slice(point).replace(/0+$/, "");
  let v = whole;
  // Toward +infinity for up, -infinity otherwise.
  if (rest !== "" && up !== negative) v += 1n;
  const out = Number(negative ? -v : v);
  if (!Number.isSafeInteger(out)) throw new Error(`${JSON.stringify(value)} is past the safe integer range`);
  return out;
}

function numberText(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`not a finite number: ${n}`);
  return String(n);
}

/** How long a book read may take, the request and its body, in seconds. */
export const BOOK_TIMEOUT_SECONDS = 10;

/** A failed book request or body read, as the reason the quote names: a timeout by its seconds, anything else by its error. */
function fetchFailure(err: unknown): string {
  if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
    return `clob.polymarket.com did not answer within ${BOOK_TIMEOUT_SECONDS} s`;
  }
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

/**
 * The token's book from Polymarket's CLOB (GET /book?token_id=), the asks
 * for a buy and the bids for a sell: levels as {"price", "size"} decimal
 * strings, in dollars and contracts, as the CLOB's market channel sends them,
 * and min_order_size in contracts. An ask's price rounds up and a bid's down
 * past six decimals, and sizes down, so a quote never counts on more than the
 * book holds.
 *
 * TODO(decision): the shape is the CLOB's book as the market channel's book
 * event carries it (tape internal/venue/polymarket/live.go); the REST page
 * could not be read on 14 Nov 2026 (docs.polymarket.com served an expired
 * certificate). A staging recording of one /book reply confirms it, and shows
 * whether the CLOB answers 404 for a token with no book (a closed market),
 * which would then read as an empty book, not unreachable.
 */
export const readPolymarketBook: BookReader = async (request, fetchImpl) => {
  const url = `${POLYMARKET_CLOB_URL}/book?token_id=${encodeURIComponent(request.tokenId)}`;
  let response: Response;
  try {
    // A redirect is not followed: a block page reached through one is a
    // status the check below names, as Python's client reports it.
    response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": `skewtape-ts/${VERSION}` },
      signal: AbortSignal.timeout(BOOK_TIMEOUT_SECONDS * 1000),
    });
  } catch (err) {
    throw new BookUnavailable(fetchFailure(err));
  }
  if (response.type === "opaqueredirect") throw new BookUnavailable("clob.polymarket.com answered with a redirect");
  if (response.status !== 200) throw new BookUnavailable(`clob.polymarket.com answered HTTP ${response.status}`);
  // The timeout covers the body read too, and is named as the request's is.
  let text: string;
  try {
    text = await response.text();
  } catch (err) {
    throw new BookUnavailable(fetchFailure(err));
  }
  try {
    const body = JSON.parse(text) as { asks?: Array<{ price: string; size: string }>; bids?: Array<{ price: string; size: string }>; min_order_size?: string | null };
    const raw = (request.side === "buy" ? body.asks : body.bids) ?? [];
    const levels = [];
    for (const l of raw) {
      const size = micros(l.size);
      if (size > 0) levels.push({ price_micros: micros(l.price, request.side === "buy"), size_micro: size });
    }
    const min = body.min_order_size;
    return { levels, min_size_micro: min === undefined || min === null || min === "" ? 0 : micros(min, true) };
  } catch (err) {
    throw new BookUnavailable(`clob.polymarket.com sent a book this version cannot read (${err instanceof Error ? err.message : String(err)})`);
  }
};

/**
 * A kalshi member's book from Kalshi's public orderbook (GET
 * /markets/{ticker}/orderbook, through kalshi.ts with no key, one try).
 * Kalshi lists bids only, yes and no: a no bid at p is a yes ask at 1 - p.
 * So a buy of yes takes the no bids at 1 - p (rounded up past six decimals)
 * and a buy of no the yes bids at 1 - p; a sell of yes takes the yes bids
 * and a sell of no the no bids (rounded down). Counts are rounded down to
 * millionths.
 *
 * The size step: Kalshi counts in hundredths of a contract where a market
 * allows fractions and in whole contracts elsewhere (docs.kalshi.com,
 * fixed-point migration, 5 Nov 2026), and names no field that says which. A
 * book with a fractional count on either side is taken as fractional (0.01);
 * any other as whole contracts, so a quote never counts on a size the market
 * may refuse. Kalshi documents no minimum order beyond that.
 */
export const readKalshiBook: BookReader = async (request, fetchImpl) => {
  if (request.tokenId !== "yes" && request.tokenId !== "no") {
    throw new BookUnavailable(`Kalshi's book has a yes and a no side, and the token is ${JSON.stringify(request.tokenId)}`);
  }
  let book: KalshiOrderbook;
  try {
    book = await new Kalshi({ fetch: fetchImpl, maxRetries: 0, timeout: BOOK_TIMEOUT_SECONDS }).orderbook(request.marketId);
  } catch (err) {
    if (err instanceof KalshiError) throw new BookUnavailable(`Kalshi's orderbook for ${request.marketId}: ${err.message}`);
    throw new BookUnavailable(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  }
  // kalshi.ts leaves out a row that is not [price, count]: here that is a
  // book this version cannot read, not a thinner side, which would quietly
  // move a quote to another venue.
  const sides = book.raw.orderbook_fp as Record<string, unknown> | undefined;
  for (const [side, parsed] of [
    ["yes_dollars", book.yes],
    ["no_dollars", book.no],
  ] as const) {
    const rows = sides?.[side];
    if (rows !== undefined && rows !== null && (!Array.isArray(rows) || rows.length !== parsed.length)) {
      throw new BookUnavailable(`Kalshi sent a book this version cannot read (a row of ${side} is not [price, count])`);
    }
  }
  const [same, other] = request.tokenId === "yes" ? [book.yes, book.no] : [book.no, book.yes];
  const buy = request.side === "buy";
  try {
    const levels = [];
    for (const l of buy ? other : same) {
      const size = micros(l.count_fp);
      // floor and ceil of the price in millionths: 1 - p rounded up is
      // MICRO - floor(p).
      const lo = micros(l.price_dollars);
      if (!(micros(l.price_dollars, true) > 0 && lo < MICRO)) throw new Error(`price ${l.price_dollars} is outside (0, 1)`);
      if (size > 0) levels.push({ price_micros: buy ? MICRO - lo : lo, size_micro: size });
    }
    const fractional = [...book.yes, ...book.no].some((l) => micros(l.count_fp) % MICRO !== 0);
    return { levels, size_step_micro: fractional ? KALSHI_FRACTION_MICRO : MICRO };
  } catch (err) {
    throw new BookUnavailable(`Kalshi sent a book this version cannot read (${err instanceof Error ? err.message : String(err)})`);
  }
};

/**
 * A kalshi_dflow member trades through DFlow (ADR-0016), whose orderbook
 * needs DFlow access, not set up yet, so the member is left out with that
 * reason, plainly; nothing reads the book another way. (A kalshi member is
 * read from Kalshi's own book: readKalshiBook.)
 *
 * TODO(decision): DFlow's orderbook endpoint, its shape and the key it needs
 * (production access is by request). Until then a caller can pass its own
 * reader in bookReaders.
 */
export const readKalshiBookThroughDflow: BookReader = async () => {
  throw new BookUnavailable("kalshi_dflow's book is read through DFlow's orderbook, and DFlow access is not set up yet");
};

export const DEFAULT_BOOK_READERS: Readonly<Record<string, BookReader>> = {
  polymarket: readPolymarketBook,
  kalshi: readKalshiBook,
  kalshi_dflow: readKalshiBookThroughDflow,
};

/** Each outcome's name (its label, or its token id when the market gives two outcomes the same label) to its token id. */
function names(member: QuoteContextMember): Map<string, string> {
  const labels = member.tokens.map((o) => o.label);
  const repeats = new Set(labels).size !== labels.length;
  return new Map(member.tokens.map((o) => [repeats ? o.token_id : o.label, o.token_id]));
}

function tokenFor(member: QuoteContextMember, outcome: string): string | undefined {
  const byName = names(member);
  for (const [name, eventOutcome] of Object.entries(member.outcome_map)) {
    if (eventOutcome === outcome && byName.has(name)) return byName.get(name);
  }
  return undefined;
}

function feeOf(member: QuoteContextMember): FeeSchedule | null {
  const fee = member.fee;
  if (!fee) return null;
  return { formula: fee.formula, rounding: fee.rounding, taker_params: { ...fee.taker_params }, min_fee_micros: fee.min_fee_micros ?? null };
}

/** The event's outcome names a quote can take, as the members' outcome maps name them. */
export function outcomesOf(context: QuoteContext): string[] {
  const seen: string[] = [];
  for (const m of context.members) for (const v of Object.values(m.outcome_map)) if (!seen.includes(v)) seen.push(v);
  return seen;
}

/**
 * A quote on a context already read: each member's book read with its
 * venue's reader (bookReaders first, then the defaults), then computeQuote.
 * A member whose fee_status is blocked is left out without reading anything,
 * and a rule mismatch is refused before any book is read.
 */
export async function quoteFromContext(context: QuoteContext, options: QuoteOptions): Promise<QuoteResult> {
  const { outcome, side } = options;
  if (side !== "buy" && side !== "sell") throw new InvalidQuoteInputError(`side ${JSON.stringify(side)} is neither buy nor sell`);
  let size: number;
  try {
    size = micros(options.size);
    if (micros(options.size, true) !== size) throw new Error(`size ${options.size} has more than six decimals`);
  } catch (err) {
    throw new InvalidQuoteInputError(err instanceof Error ? err.message : String(err));
  }
  const known = outcomesOf(context);
  if (!known.includes(outcome)) throw new InvalidQuoteInputError(`outcome ${JSON.stringify(outcome)} is not one of the event's: ${known.join(", ") || "none"}`);
  // Before any book is read (ARCHITECTURE 13.1, step 2).
  if (!context.resolution_equal && !options.allowRuleMismatch) throw new RuleMismatchError(context.rule_note);
  const readers = { ...DEFAULT_BOOK_READERS, ...(options.bookReaders ?? {}) };
  const fetchImpl = options.venueFetch ?? fetch;
  const members = await Promise.all(
    context.members.map(async (m): Promise<QuoteMember> => {
      const member: QuoteMember = { venue: m.venue, market_id: m.market_id, token_id: "", fee_status: m.fee_status, fee_per: m.fee_per, fee: feeOf(m), book: null };
      if (m.fee_status === "blocked") return { ...member, blocked: true };
      const token = tokenFor(m, outcome);
      if (token === undefined) return { ...member, unreachable: `no token of the market maps to ${JSON.stringify(outcome)}` };
      member.token_id = token;
      const reader = readers[m.venue];
      if (!reader) return { ...member, unreachable: `sk.quote has no book reader for ${m.venue}; pass one in bookReaders` };
      try {
        member.book = await reader({ venue: m.venue, marketId: m.market_id, tokenId: token, side }, fetchImpl);
      } catch (err) {
        if (!(err instanceof BookUnavailable)) throw err;
        member.unreachable = err.message || "the book could not be read";
      }
      return member;
    }),
  );
  return computeQuote({
    event_id: context.event_id,
    side,
    size_micro: size,
    resolution_equal: context.resolution_equal,
    rule_note: context.rule_note,
    allow_rule_mismatch: options.allowRuleMismatch ?? false,
    members,
  });
}

export { MICRO };
