/**
 * sk.kalshi(): the optional live Kalshi client, under the user's own Kalshi
 * membership (ARCHITECTURE 12, story E3; ADR-0022).
 *
 * It calls Kalshi's Trade API (/trade-api/v2) from the user's machine, read
 * only: markets, one market, trades, the orderbook and candlesticks. It
 * writes nothing to disk and its calls never go to a Skewtape host. It is
 * not how Skewtape delivers Kalshi data: markets, fills, candles and
 * resolutions ship from the API and the bundles under the Kalshi data
 * licence; this client is a reading of the live venue beside them.
 *
 * A key is optional and comes from the options only (accessKey and
 * privateKey, the user's own, from wherever the user keeps it); no
 * environment variable is read. With one (the key id and the PEM private key,
 * Ed25519 or RSA) every request carries the headers Kalshi's docs ask for,
 * the timestamp in milliseconds, the method and the path signed with
 * node:crypto, which puts the calls under the account's own rate-limit tier.
 * Without one the calls are public requests. A 429 is retried with an
 * exponential backoff (Kalshi sends no Retry-After); a request past timeout
 * seconds (30 by default) and any other error is a KalshiError.
 *
 * Prices come back as Kalshi sends them, as dollar strings, and counts as
 * fixed-point strings. Every row keeps the whole JSON object in raw for the
 * fields not named here. Kalshi serves older trades and settled markets from
 * its /historical routes, past a cutoff that moves; this client does not call
 * them, so rows before the cutoff are not here: the history is Skewtape's
 * (sk.fills, sk.markets).
 */

import { constants, createPrivateKey, sign as signWith, type KeyObject } from "node:crypto";

import { ConfigurationError, SkewtapeError, retryAfterSeconds, type ErrorFields } from "./errors.js";
import { Paginated, type Page } from "./paginated.js";
import { VERSION } from "./version.js";

/** The production Trade API host Kalshi's docs prefer (api.elections.kalshi.com stays supported; pass baseUrl for it or for the demo host). */
export const DEFAULT_KALSHI_BASE_URL = "https://external-api.kalshi.com/trade-api/v2";
/** The matched-event member venues whose market_id is a Kalshi ticker. */
export const KALSHI_VENUES: ReadonlySet<string> = new Set(["kalshi", "kalshi_dflow"]);
export type KalshiPeriod = "1m" | "1h" | "1d";
/** Candlestick sizes, as sk.candles names them, to Kalshi's period_interval minutes. */
export const PERIODS: Readonly<Record<KalshiPeriod, 1 | 60 | 1440>> = { "1m": 1, "1h": 60, "1d": 1440 };

/**
 * An error from Kalshi's API. status is the HTTP status, code and message
 * what Kalshi sent ({"error": {"code", "message", "details"}}, or the flat
 * {"code", "message", "details"} its docs' schema shows), details the detail
 * string when there is one (an authentication error says why there).
 */
export class KalshiError extends SkewtapeError {
  readonly details: string | undefined;

  constructor(message: string, fields: ErrorFields & { details?: string | undefined } = {}) {
    super(message, fields);
    this.details = fields.details;
  }
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function record(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** The KalshiError for a non-2xx response, from either error shape. */
export function kalshiError(status: number, headers: Headers, body: string): KalshiError {
  let parsed: unknown;
  try {
    parsed = body ? JSON.parse(body) : {};
  } catch {
    parsed = undefined;
  }
  const outer = record(parsed);
  const e = "error" in outer && outer.error !== null && typeof outer.error === "object" ? record(outer.error) : outer;
  const code = str(e.code) ?? undefined;
  const message = str(e.message) ?? `Kalshi HTTP ${status}${code ? ` ${code}` : ""}`;
  return new KalshiError(message, { status, code, details: str(e.details) ?? undefined, retryAfter: retryAfterSeconds(headers) });
}

/** A Kalshi RFC 3339 time as a Date, null when absent or odd. */
function time(v: unknown): Date | null {
  if (typeof v !== "string" || v === "") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** A moment as Kalshi's Unix seconds: a Date, an ISO string, or seconds already. */
function unix(v: Date | number | string): number {
  if (v instanceof Date) return Math.floor(v.getTime() / 1000);
  if (typeof v === "number") return Math.floor(v);
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new ConfigurationError(`${v} is not a time`);
  return Math.floor(d.getTime() / 1000);
}

/**
 * The series ticker a Kalshi market ticker starts with: KXSAMPLE for
 * KXSAMPLE-26NOV05-A. Every market ticker is its event
 * ticker and an outcome, and every event ticker its series ticker and a date
 * or a strike, so the first segment is the series (true of every market in
 * tape's Kalshi recordings, test/fixtures/kalshi); candlesticks takes
 * seriesTicker when a market does not follow the pattern.
 */
export function seriesTickerOf(ticker: string): string {
  return ticker.split("-", 1)[0] ?? ticker;
}

/** One Kalshi market, as GET /markets lists it; series_ticker is derived from the ticker, raw is the whole row. */
export interface KalshiMarket {
  ticker: string;
  event_ticker: string | null;
  series_ticker: string;
  market_type: string | null;
  title: string | null;
  yes_sub_title: string | null;
  no_sub_title: string | null;
  status: string | null;
  result: string | null;
  open_time: Date | null;
  close_time: Date | null;
  expiration_time: Date | null;
  yes_bid_dollars: string | null;
  yes_ask_dollars: string | null;
  no_bid_dollars: string | null;
  no_ask_dollars: string | null;
  last_price_dollars: string | null;
  volume_fp: string | null;
  volume_24h_fp: string | null;
  open_interest_fp: string | null;
  raw: Record<string, unknown>;
}

export function marketFromRaw(raw: Record<string, unknown>): KalshiMarket {
  const ticker = str(raw.ticker) ?? "";
  return {
    ticker,
    event_ticker: str(raw.event_ticker),
    series_ticker: seriesTickerOf(ticker),
    market_type: str(raw.market_type),
    title: str(raw.title),
    yes_sub_title: str(raw.yes_sub_title),
    no_sub_title: str(raw.no_sub_title),
    status: str(raw.status),
    result: str(raw.result),
    open_time: time(raw.open_time),
    close_time: time(raw.close_time),
    expiration_time: time(raw.expiration_time),
    yes_bid_dollars: str(raw.yes_bid_dollars),
    yes_ask_dollars: str(raw.yes_ask_dollars),
    no_bid_dollars: str(raw.no_bid_dollars),
    no_ask_dollars: str(raw.no_ask_dollars),
    last_price_dollars: str(raw.last_price_dollars),
    volume_fp: str(raw.volume_fp),
    volume_24h_fp: str(raw.volume_24h_fp),
    open_interest_fp: str(raw.open_interest_fp),
    raw,
  };
}

/** One public trade, as GET /markets/trades lists it: the taker's outcome side and book side, both prices, the count. */
export interface KalshiTrade {
  trade_id: string;
  ticker: string | null;
  created_time: Date | null;
  count_fp: string | null;
  yes_price_dollars: string | null;
  no_price_dollars: string | null;
  taker_outcome_side: string | null;
  taker_book_side: string | null;
  is_block_trade: boolean;
  raw: Record<string, unknown>;
}

export function tradeFromRaw(raw: Record<string, unknown>): KalshiTrade {
  return {
    trade_id: str(raw.trade_id) ?? "",
    ticker: str(raw.ticker),
    created_time: time(raw.created_time),
    count_fp: str(raw.count_fp),
    yes_price_dollars: str(raw.yes_price_dollars),
    no_price_dollars: str(raw.no_price_dollars),
    taker_outcome_side: str(raw.taker_outcome_side),
    taker_book_side: str(raw.taker_book_side),
    is_block_trade: raw.is_block_trade === true,
    raw,
  };
}

/** One orderbook level: the price in dollars and the contracts at it. */
export interface KalshiLevel {
  price_dollars: string;
  count_fp: string;
}

/**
 * The resting bids of one market, as GET /markets/{ticker}/orderbook returns
 * them: yes bids and no bids, each ascending by price, so the best bid of a
 * side is its last level (a no bid at p is a yes ask at 1 - p). Kalshi
 * returns no asks and no order counts. A market with no book comes back with
 * two empty sides.
 */
export interface KalshiOrderbook {
  ticker: string;
  yes: KalshiLevel[];
  no: KalshiLevel[];
  best_yes_bid: KalshiLevel | null;
  best_no_bid: KalshiLevel | null;
  raw: Record<string, unknown>;
}

function levels(rows: unknown): KalshiLevel[] {
  if (!Array.isArray(rows)) return [];
  const out: KalshiLevel[] = [];
  for (const row of rows) {
    if (Array.isArray(row) && row.length === 2 && typeof row[0] === "string" && typeof row[1] === "string") out.push({ price_dollars: row[0], count_fp: row[1] });
  }
  return out;
}

/**
 * The book from Kalshi's reply. A reply without an orderbook_fp object is a
 * shape this client does not know and throws KalshiError, so it is never read
 * as an empty book; an empty or null side is an empty side.
 */
export function orderbookFromRaw(ticker: string, raw: Record<string, unknown>): KalshiOrderbook {
  const fp = raw.orderbook_fp;
  if (fp === null || typeof fp !== "object" || Array.isArray(fp)) {
    throw new KalshiError(`Kalshi's orderbook reply for ${ticker} has no orderbook_fp object: a shape this client does not know`, { status: 200 });
  }
  const book = record(fp);
  const yes = levels(book.yes_dollars);
  const no = levels(book.no_dollars);
  return { ticker, yes, no, best_yes_bid: yes.at(-1) ?? null, best_no_bid: no.at(-1) ?? null, raw };
}

/** Open, high, low and close in dollars, null where the period had none. */
export interface KalshiOHLC {
  open_dollars: string | null;
  high_dollars: string | null;
  low_dollars: string | null;
  close_dollars: string | null;
}

function ohlc(raw: unknown): KalshiOHLC {
  const r = record(raw);
  return { open_dollars: str(r.open_dollars), high_dollars: str(r.high_dollars), low_dollars: str(r.low_dollars), close_dollars: str(r.close_dollars) };
}

/**
 * One candlestick: the period it ends (end_period, Kalshi's end_period_ts,
 * inclusive) and starts (both null when Kalshi sends no end), its length in
 * minutes; the trade price's open, high, low and close (null in a period with
 * no trade), its volume and open interest, and the yes bid and yes ask
 * distributions.
 */
export interface KalshiCandlestick {
  end_period: Date | null;
  start_period: Date | null;
  period_minutes: number;
  price: KalshiOHLC;
  yes_bid: KalshiOHLC;
  yes_ask: KalshiOHLC;
  volume_fp: string | null;
  open_interest_fp: string | null;
  raw: Record<string, unknown>;
}

export function candlestickFromRaw(raw: Record<string, unknown>, periodMinutes: number): KalshiCandlestick {
  const end = typeof raw.end_period_ts === "number" ? new Date(raw.end_period_ts * 1000) : null;
  return {
    end_period: end,
    start_period: end === null ? null : new Date(end.getTime() - periodMinutes * 60_000),
    period_minutes: periodMinutes,
    price: ohlc(raw.price),
    yes_bid: ohlc(raw.yes_bid),
    yes_ask: ohlc(raw.yes_ask),
    volume_fp: str(raw.volume_fp),
    open_interest_fp: str(raw.open_interest_fp),
    raw,
  };
}

/**
 * Signs a request as Kalshi's docs say: the timestamp in milliseconds, the
 * method and the path (from /trade-api/v2, no query string), with Ed25519 or
 * RSA-PSS SHA-256 (MGF1 SHA-256, the salt the digest's length), base64, in
 * KALSHI-ACCESS-KEY, KALSHI-ACCESS-SIGNATURE and KALSHI-ACCESS-TIMESTAMP.
 */
class Signer {
  private readonly signMessage: (message: Buffer) => Buffer;

  constructor(
    readonly accessKey: string,
    pem: string,
  ) {
    let key: KeyObject;
    try {
      key = createPrivateKey(pem);
    } catch (err) {
      throw new ConfigurationError(`the Kalshi private key is not a PEM private key: ${(err as Error).message}`);
    }
    if (key.asymmetricKeyType === "ed25519") {
      this.signMessage = (message) => signWith(null, message, key);
    } else if (key.asymmetricKeyType === "rsa") {
      this.signMessage = (message) => signWith("sha256", message, { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST });
    } else {
      throw new ConfigurationError(`the Kalshi private key is ${key.asymmetricKeyType ?? "unknown"}; Kalshi keys are Ed25519 or RSA`);
    }
  }

  headers(method: string, path: string, timestampMs: number): Record<string, string> {
    const signature = this.signMessage(Buffer.from(`${timestampMs}${method}${path}`));
    return { "KALSHI-ACCESS-KEY": this.accessKey, "KALSHI-ACCESS-SIGNATURE": signature.toString("base64"), "KALSHI-ACCESS-TIMESTAMP": String(timestampMs) };
  }
}

/** What the join helpers read of a matched event: sk.events.get's MatchedEvent fits. */
export interface KalshiEventLike {
  members: ReadonlyArray<{ venue: string; market_id: string; status: string }>;
}

/**
 * The Kalshi tickers of a matched event: the market_id of its members on
 * kalshi and kalshi_dflow (both use the ticker as the id), active ones unless
 * includeInactive, in member order, each once.
 */
export function kalshiTickers(event: KalshiEventLike, includeInactive = false): string[] {
  const out: string[] = [];
  for (const m of event.members) {
    if (KALSHI_VENUES.has(m.venue) && m.market_id && (includeInactive || m.status === "active") && !out.includes(m.market_id)) out.push(m.market_id);
  }
  return out;
}

export interface KalshiOptions {
  /** The user's own key id; with privateKey, every request is signed. Never read from the environment. */
  accessKey?: string;
  /** The user's own PEM private key (Ed25519 or RSA). */
  privateKey?: string;
  baseUrl?: string;
  /** How many times a 429 is retried, with a backoff of 0.5, 1 and 2 seconds. Three by default. */
  maxRetries?: number;
  /** How long one request may take, in seconds; 30 by default. A request past it throws a KalshiError. */
  timeout?: number;
  /** The fetch to use; the global one by default. */
  fetch?: typeof fetch;
  /** How to wait, in seconds; a timer by default. Tests inject their own. */
  sleep?: (seconds: number) => Promise<void>;
  /** The clock, in milliseconds since the epoch; Date.now by default. */
  now?: () => number;
}

export interface KalshiMarketsOptions {
  /** open, closed, settled or unopened. */
  status?: string;
  seriesTicker?: string;
  eventTicker?: string;
  /** A list of tickers, in one request. */
  tickers?: string[];
  /** false (the default) leaves the multivariate collections out, as the Skewtape data does; true lists only them; null lists both. */
  multivariate?: boolean | null;
  limit?: number;
}

export interface KalshiTradesOptions {
  ticker?: string;
  /** A Date, an ISO string or Unix seconds. */
  since?: Date | number | string;
  until?: Date | number | string;
  /** true keeps block trades only, false leaves them out; left out, all. */
  blockTrades?: boolean;
  limit?: number;
}

export interface KalshiCandlesticksOptions {
  since: Date | number | string;
  /** Now by default. */
  until?: Date | number | string;
  /** 1m, 1h or 1d (as sk.candles names them), or Kalshi's 1, 60 or 1440 minutes; 1h by default. */
  period?: KalshiPeriod | 1 | 60 | 1440;
  /** The series, derived from the ticker when left out. */
  seriesTicker?: string;
}

function defaultSleep(seconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

/**
 * The live Kalshi client. Build it as sk.kalshi(...) or on its own:
 *
 *     const kalshi = sk.kalshi();                                   // public requests
 *     const kalshi = sk.kalshi({ accessKey: keyId, privateKey: pem }); // the user's own key
 *     for await (const market of kalshi.markets({ status: "open", seriesTicker: "KXSAMPLE" })) ...
 *
 * The key id and the private key come from the options only, never from the
 * environment, and one without the other is refused.
 */
export class Kalshi {
  readonly baseUrl: string;
  readonly maxRetries: number;
  readonly timeout: number;
  /** Whether the calls are signed with a key. */
  readonly authenticated: boolean;
  private readonly pathPrefix: string;
  private readonly signer: Signer | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (seconds: number) => Promise<void>;
  private readonly now: () => number;

  constructor(options: KalshiOptions = {}) {
    const accessKey = options.accessKey || undefined;
    const privateKey = options.privateKey || undefined;
    if ((accessKey === undefined) !== (privateKey === undefined)) {
      throw new ConfigurationError("a Kalshi key is the key id and the private key together: pass accessKey and privateKey");
    }
    if (options.maxRetries !== undefined && options.maxRetries < 0) throw new ConfigurationError("maxRetries must not be negative");
    if (options.timeout !== undefined && !(options.timeout > 0)) throw new ConfigurationError("timeout is seconds, above zero");
    this.timeout = options.timeout ?? 30;
    this.baseUrl = (options.baseUrl ?? DEFAULT_KALSHI_BASE_URL).replace(/\/+$/, "");
    this.pathPrefix = new URL(this.baseUrl).pathname.replace(/\/+$/, "");
    this.signer = accessKey !== undefined && privateKey !== undefined ? new Signer(accessKey, privateKey) : undefined;
    this.authenticated = this.signer !== undefined;
    this.maxRetries = options.maxRetries ?? 3;
    this.fetchImpl = options.fetch ?? fetch;
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
  }

  private async get(path: string, query: Record<string, string | number | undefined> = {}): Promise<unknown> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { Accept: "application/json", "User-Agent": `skewtape-ts/${VERSION}` };
      if (this.signer) Object.assign(headers, this.signer.headers("GET", this.pathPrefix + path, this.now()));
      let response: Response;
      try {
        // The timeout covers the whole request, the body read included. A
        // redirect is not followed, as Python's client follows none: a 3xx is
        // a KalshiError naming its status.
        response = await this.fetchImpl(url.toString(), { method: "GET", redirect: "manual", headers, signal: AbortSignal.timeout(this.timeout * 1000) });
      } catch (err) {
        throw this.timedOut(err);
      }
      // A browser's fetch hides a manual redirect's status: say what it was.
      if (response.type === "opaqueredirect") throw new KalshiError("Kalshi answered with a redirect, which this client does not follow", { status: response.status });
      if (response.status === 429 && attempt < this.maxRetries) {
        // The body is not read; cancelling it frees the connection.
        await response.body?.cancel();
        await this.sleep(retryAfterSeconds(response.headers) ?? 0.5 * 2 ** attempt);
        continue;
      }
      let body: string;
      try {
        body = await response.text();
      } catch (err) {
        throw this.timedOut(err);
      }
      if (response.ok) {
        try {
          return JSON.parse(body) as unknown;
        } catch {
          throw new KalshiError("Kalshi sent a body that is not JSON", { status: response.status });
        }
      }
      throw kalshiError(response.status, response.headers, body);
    }
  }

  /** A timeout or abort, while the request or its body is read, as the KalshiError naming the seconds; anything else as it came. */
  private timedOut(err: unknown): unknown {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) return new KalshiError(`the Kalshi request took longer than ${this.timeout} s`);
    return err;
  }

  /** GET /markets: by status, series, event or tickers, the multivariate collections left out unless asked for. Settled markets past Kalshi's historical cutoff are not listed here; sk.markets has them. */
  markets(options: KalshiMarketsOptions = {}): Paginated<KalshiMarket> {
    const mve = options.multivariate === null ? undefined : options.multivariate ? "only" : "exclude";
    return new Paginated(async (cursor): Promise<Page<KalshiMarket>> => {
      const body = record(
        await this.get("/markets", {
          limit: options.limit ?? 100,
          cursor,
          status: options.status,
          series_ticker: options.seriesTicker,
          event_ticker: options.eventTicker,
          tickers: options.tickers?.length ? options.tickers.join(",") : undefined,
          mve_filter: mve,
        }),
      );
      const rows = Array.isArray(body.markets) ? body.markets : [];
      return { items: rows.map((m) => marketFromRaw(record(m))), nextCursor: str(body.cursor) || null };
    });
  }

  /** GET /markets/{ticker}: one market. */
  async market(ticker: string): Promise<KalshiMarket> {
    const body = record(await this.get(`/markets/${encodeURIComponent(ticker)}`));
    if (body.market === null || typeof body.market !== "object") throw new KalshiError(`Kalshi sent no market for ${ticker}`, { status: 200 });
    return marketFromRaw(record(body.market));
  }

  /** GET /markets/trades: public trades of one market or of all, from since to until, in Kalshi's order (newest first). Trades older than Kalshi's historical cutoff are not here; sk.fills has them. */
  trades(options: KalshiTradesOptions = {}): Paginated<KalshiTrade> {
    return new Paginated(async (cursor): Promise<Page<KalshiTrade>> => {
      const body = record(
        await this.get("/markets/trades", {
          limit: options.limit ?? 100,
          cursor,
          ticker: options.ticker,
          min_ts: options.since === undefined ? undefined : unix(options.since),
          max_ts: options.until === undefined ? undefined : unix(options.until),
          is_block_trade: options.blockTrades === undefined ? undefined : String(options.blockTrades),
        }),
      );
      const rows = Array.isArray(body.trades) ? body.trades : [];
      return { items: rows.map((t) => tradeFromRaw(record(t))), nextCursor: str(body.cursor) || null };
    });
  }

  /** GET /markets/{ticker}/orderbook: the resting bids of one market, every level or the best depth levels of each side (1 to 100). */
  async orderbook(ticker: string, options: { depth?: number } = {}): Promise<KalshiOrderbook> {
    const body = record(await this.get(`/markets/${encodeURIComponent(ticker)}/orderbook`, { depth: options.depth }));
    return orderbookFromRaw(ticker, body);
  }

  /**
   * GET /series/{series}/markets/{ticker}/candlesticks: the sticks of one size
   * ending from since to until (now by default). Kalshi serves at most 5,000
   * periods a request and a 1d stick is a New York day.
   */
  async candlesticks(ticker: string, options: KalshiCandlesticksOptions): Promise<KalshiCandlestick[]> {
    const period = options.period ?? "1h";
    const minutes = typeof period === "string" ? PERIODS[period] : period;
    if (minutes !== 1 && minutes !== 60 && minutes !== 1440) throw new ConfigurationError(`period is 1m, 1h or 1d (or 1, 60 or 1440 minutes), not ${String(period)}`);
    const series = options.seriesTicker ?? seriesTickerOf(ticker);
    const body = record(
      await this.get(`/series/${encodeURIComponent(series)}/markets/${encodeURIComponent(ticker)}/candlesticks`, {
        start_ts: unix(options.since),
        end_ts: options.until === undefined ? Math.floor(this.now() / 1000) : unix(options.until),
        period_interval: minutes,
      }),
    );
    const rows = Array.isArray(body.candlesticks) ? body.candlesticks : [];
    return rows.map((s) => candlestickFromRaw(record(s), minutes));
  }

  /** The Kalshi tickers of a Skewtape matched event: the market_id of its kalshi and kalshi_dflow members, active ones unless includeInactive. */
  tickers(event: KalshiEventLike, options: { includeInactive?: boolean } = {}): string[] {
    return kalshiTickers(event, options.includeInactive ?? false);
  }

  /** The live Kalshi markets of a matched event, one request (GET /markets?tickers=), in the members' order; none for an event with no Kalshi member. */
  async marketsFor(event: KalshiEventLike, options: { includeInactive?: boolean } = {}): Promise<KalshiMarket[]> {
    const wanted = this.tickers(event, options);
    if (wanted.length === 0) return [];
    const byTicker = new Map<string, KalshiMarket>();
    for await (const m of this.markets({ tickers: wanted })) byTicker.set(m.ticker, m);
    return wanted.flatMap((t) => byTicker.get(t) ?? []);
  }
}
