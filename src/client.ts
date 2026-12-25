/**
 * The facade: sk.markets, sk.events (and sk.events.get), sk.pairs, sk.fills,
 * sk.candles, sk.resolutions, sk.resolutionLedger (and sk.resolutionLedger.get),
 * sk.fees, sk.venues, sk.download and sk.quote
 * (quote.ts), over the openapi-fetch client typed by the generated schema.
 * Lists come back as a Paginated: iterate (for await) for the items across
 * pages, .pages() for the pages themselves, .first() for the first item.
 * limit is the most items a list returns (left out: every item) and pageSize
 * how many one request asks for, so sk.markets({ limit: 2 }) is two markets
 * and one request (./paginated.ts). A 429 rate_limited, and a GET's 503 (the
 * API could not reach its database for a moment), are sent again after the
 * server's Retry-After; every other error, a quota_exceeded 429 included, is
 * a SkewtapeError with the envelope's fields, thrown at once.
 * sk.kalshi() is the optional live Kalshi client (./kalshi.ts), apart from
 * the API. sk.route builds an unsigned order with the developer's own code
 * (./route.ts) and sk.geoblock asks a venue's own geoblock check
 * (./geoblock.ts); neither sends the API key.
 */

import { resolve, sep } from "node:path";

import createOpenapiClient from "openapi-fetch";

import { CANDLE_MICROS, runBacktest, settledAt, type BacktestResult, type Trade } from "./backtest.js";
import { downloadFile, holds, verifyChecksums, type DownloadOptions } from "./download.js";
import { ConfigurationError, NotFoundError, SkewtapeError, errorFromResponse, retryAfterSeconds } from "./errors.js";
import { Stream, feedUrl, type StreamOptions } from "./stream.js";
import { geoblock } from "./geoblock.js";
import { route } from "./route.js";
import type { components, paths } from "./generated/schema.js";
import { parseMicros } from "./exact.js";
import type { FeeRowInput } from "./fees.js";
import { Kalshi, type KalshiOptions } from "./kalshi.js";
import { Paginated, type ListOptions, type Page } from "./paginated.js";
import { quoteFromContext, type QuoteContext, type QuoteOptions } from "./quote.js";
import type { QuoteResult } from "./quote-math.js";
import { VERSION } from "./version.js";

export { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, Paginated, type ListOptions, type Page } from "./paginated.js";

export const DEFAULT_BASE_URL = "https://api.skewtape.com";
export const ENV_API_KEY = "SKEWTAPE_API_KEY";

type Schemas = components["schemas"];
export type Market = Schemas["Market"];
export type MatchedEvent = Schemas["MatchedEvent"];
export type MatchedEventMember = Schemas["MatchedEventMember"];
export type Fill = Schemas["Fill"];
export type Candle = Schemas["Candle"];
export type Resolution = Schemas["Resolution"];
export type ResolutionLedgerEntry = Schemas["ResolutionLedgerEntry"];
export type ResolutionLedgerMember = Schemas["ResolutionLedgerMember"];
export type ResolutionLedgerAgreement = Schemas["ResolutionLedgerAgreement"];
export type Fee = Schemas["Fee"];
export type Venue = Schemas["Venue"];
export type Bundle = Schemas["Bundle"];
export type BundleFile = Schemas["BundleFile"];
export type DownloadURL = Schemas["DownloadURL"];

/** Options of sk.download.bundle: the plain fetch for the files, and progress per file. */
export interface BundleDownloadOptions {
  /** The fetch for the files (the global one by default). The file host never sees the API key. */
  fetch?: typeof fetch | undefined;
  /** Called after each chunk with the file's path, the bytes so far and its size. */
  onProgress?: ((path: string, done: number, total: number | undefined) => void) | undefined;
}

type Query<P extends keyof paths> = paths[P] extends { get: { parameters: { query?: infer Q } } } ? NonNullable<Q> : never;

export interface SkewtapeOptions {
  /** The API key; SKEWTAPE_API_KEY when left out. */
  apiKey?: string;
  baseUrl?: string;
  /** How many times a request is sent again, in all, after a 429 rate_limited or a GET's 503, waiting the server's Retry-After. Three by default. */
  maxRetries?: number;
  /** How long one request may take, in seconds; 30 by default. A request past it throws a SkewtapeError. */
  timeout?: number;
  /** The fetch to use; the global one by default. */
  fetch?: typeof fetch;
  /** How to wait, in seconds; a timer by default. Tests inject their own. */
  sleep?: (seconds: number) => Promise<void>;
}

export interface MarketsOptions extends ListOptions {
  venue?: string;
  marketId?: string[];
  updatedSince?: Date | string;
  /** Only markets in one of these statuses. */
  status?: Array<"open" | "closed" | "resolved" | "voided">;
  /** Only markets whose category label is exactly one of these (at most 20). */
  category?: string[];
  /** Only the markets of this venue event; needs venue, since event ids are per venue. */
  venueEventId?: string;
  /** Only markets whose close_at is at or after this time. */
  closeAfter?: Date | string;
  /** Only markets whose close_at is before this time. */
  closeBefore?: Date | string;
  /** Keyword search on the question, 1 to 100 characters. */
  q?: string;
  /** venue (the default), close_at, updated_at or first_seen_at. */
  sort?: "venue" | "close_at" | "updated_at" | "first_seen_at";
  /** asc (the default) or desc. */
  order?: "asc" | "desc";
  /**
   * true is status ["resolved"], false the three others (open, closed,
   * voided): filtered on the server like status, so one request per page of
   * results. Pass resolved or status, not both (a ConfigurationError).
   */
  resolved?: boolean;
}

export interface EventsOptions extends ListOptions {
  /**
   * Words separated by spaces, at most 10: an event is listed when each word
   * is part of its question or of the name of a venue one of its active
   * members is on, case and accents aside. Up to 200 characters.
   */
  q?: string;
  minConfidence?: number;
  resolutionEqual?: boolean;
  venue?: string;
  status?: "approved" | "needs_rereview" | "retired";
  /**
   * Link flag filters: true keeps the events whose every link has the flag
   * true, false those with at least one link where it is false. An event
   * where the flag is not known (null) on a link, and false on none, matches
   * neither, and an event with no link on record matches neither.
   */
  sameSubject?: boolean;
  sameMeasure?: boolean;
  sameComparator?: boolean;
  sameThreshold?: boolean;
  sameDay?: boolean;
  sameTime?: boolean;
  sameSource?: boolean;
  sameOutcomes?: boolean;
  sameVoidRules?: boolean;
  sameOtherTerms?: boolean;
  /**
   * false keeps the events published while a member market was still open,
   * true those first published after every member already had its final
   * word. A backtest that must not use a match nobody had while the markets
   * traded passes false.
   */
  matchedAfterResolution?: boolean;
  /** event_id (the default) or published_at. */
  sort?: "event_id" | "published_at";
  /** asc (the default) or desc. */
  order?: "asc" | "desc";
}

export interface FillsOptions extends ListOptions {
  since: Date | string;
  /** Now by default. */
  until?: Date | string;
  venue?: string;
  marketId?: string;
  eventId?: string;
  /** maker by default. */
  leg?: "maker" | "taker" | "all";
}

export interface CandlesOptions extends ListOptions {
  res: "1m" | "1h" | "1d";
  since: Date | string;
  until?: Date | string;
  venue?: string;
  marketId?: string;
  eventId?: string;
}

export interface ResolutionLedgerOptions extends ListOptions {
  /** Only events with a served member on this venue. */
  venue?: string;
  /** agreed, disagreed, not_comparable, partial, pending or voided. */
  agreement?: ResolutionLedgerAgreement;
  /** true: only events in which a member's resolution was disputed at least once; false: only events in which none was. */
  disputed?: boolean;
  /** true: only events in which a member's outcome was reversed at least once; false: only events in which none was. */
  reversed?: boolean;
  /** Only events whose resolved_at is at or after this time. */
  resolvedAfter?: Date | string;
  /** Only events whose resolved_at is before this time. */
  resolvedBefore?: Date | string;
}

export interface ResolutionsOptions extends ListOptions {
  venue?: string;
  /** Up to 100 market ids. */
  marketId?: string[];
  createdSince?: Date | string;
  /** Only events whose resolved_at is at or after this time. */
  resolvedAfter?: Date | string;
  /** Only events whose resolved_at is before this time. */
  resolvedBefore?: Date | string;
  /** venue (the default) or resolved_at. */
  sort?: "venue" | "resolved_at";
  /** asc (the default) or desc. */
  order?: "asc" | "desc";
}

export interface FeesOptions extends ListOptions {
  venue?: string;
}

/**
 * Options of sk.backtest: asOf (now by default), the history that prices
 * trades without a price and marks open positions (fills by default, Builder
 * and Pro; candles at candleRes, 1h by default, any size on Builder and Pro
 * and Polymarket 1d only on Free and History; none), the window looked back
 * before each such time (a day by default), voidPayout and onMissingFee as
 * in runBacktest, and any of the inputs to use instead of fetching them.
 */
export interface SkBacktestOptions {
  asOf?: Date | string;
  history?: "fills" | "candles" | "none";
  candleRes?: "1m" | "1h" | "1d";
  lookbackSeconds?: number;
  voidPayout?: string | number;
  onMissingFee?: "error" | "zero";
  fees?: Iterable<FeeRowInput>;
  markets?: Iterable<Record<string, unknown>>;
  resolutions?: Iterable<Record<string, unknown>>;
  fills?: Iterable<Record<string, unknown>>;
  candles?: Iterable<Record<string, unknown>>;
}

/**
 * The windows [t - lookback, t + 1 ms) up to each time (microseconds), as the
 * API's exclusive to reads them: dateOf drops the microseconds, so the next
 * millisecond keeps a row at t itself in. Overlapping ones merged.
 */
function windows(times: bigint[], lookback: bigint): Array<[bigint, bigint]> {
  const spans = times.map((t): [bigint, bigint] => [t - lookback, t + 1000n]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const merged: Array<[bigint, bigint]> = [];
  for (const [start, end] of spans) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = end > last[1] ? end : last[1];
    else merged.push([start, end]);
  }
  return merged;
}

function dateOf(micros: bigint): Date {
  return new Date(Number(micros / 1000n));
}

function iso(v: Date | string | undefined): string | undefined {
  return v instanceof Date ? v.toISOString() : v;
}

/** The status filter sk.markets sends: status as given, or resolved's (true is resolved, false the three others). */
function marketStatus(options: MarketsOptions): MarketsOptions["status"] {
  if (options.resolved === undefined) return options.status;
  if (options.status !== undefined) throw new ConfigurationError('pass resolved or status, not both: resolved true is status ["resolved"], false the three others');
  return options.resolved ? ["resolved"] : ["open", "closed", "voided"];
}

function defaultSleep(seconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

/** How many of an event's members are active. */
export function activeMembers(event: MatchedEvent): number {
  return event.members.filter((m) => m.status === "active").length;
}

type Result<T> = { data?: T; error?: unknown; response: Response };

/** The envelope's code in an openapi-fetch error body, when it is one. */
function envelopeCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object" || !("error" in error)) return undefined;
  const e = (error as { error: unknown }).error;
  return e !== null && typeof e === "object" && typeof (e as { code?: unknown }).code === "string" ? (e as { code: string }).code : undefined;
}

/** A fetch that gives up after timeout seconds, unless the caller brought its own abort handle. */
function withTimeout(fetchImpl: typeof fetch, timeout: number): typeof fetch {
  return (input, init) => fetchImpl(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(timeout * 1000) });
}

export class Skewtape {
  readonly baseUrl: string;
  readonly maxRetries: number;
  readonly timeout: number;
  private readonly api: ReturnType<typeof createOpenapiClient<paths>>;
  private readonly sleep: (seconds: number) => Promise<void>;
  private readonly userSleep: ((seconds: number) => Promise<void>) | undefined;
  /** A private field: inspecting or logging the client does not show the key. */
  readonly #apiKey: string;

  constructor(options: SkewtapeOptions = {}) {
    const key = options.apiKey ?? process.env[ENV_API_KEY] ?? "";
    if (!key) throw new ConfigurationError(`no API key: pass apiKey or set ${ENV_API_KEY}`);
    if (options.maxRetries !== undefined && options.maxRetries < 0) throw new ConfigurationError("maxRetries must not be negative");
    if (options.timeout !== undefined && !(options.timeout > 0)) throw new ConfigurationError("timeout is seconds, above zero");
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#apiKey = key;
    this.maxRetries = options.maxRetries ?? 3;
    this.timeout = options.timeout ?? 30;
    this.sleep = options.sleep ?? defaultSleep;
    this.userSleep = options.sleep;
    this.api = createOpenapiClient<paths>({
      baseUrl: this.baseUrl,
      fetch: withTimeout(options.fetch ?? fetch, this.timeout),
      headers: { "X-API-Key": key, "User-Agent": `skewtape-ts/${VERSION}` },
    });
  }

  /**
   * Run one request: a 429 whose envelope says rate_limited (or carries no
   * envelope, as a proxy's would), and a 503 to a GET, sent again up to
   * maxRetries times in all after the server's Retry-After (one second
   * without it); a 2xx returned as parsed; anything else, a quota_exceeded
   * 429 included, thrown at once from the error envelope. A request past the
   * timeout is a SkewtapeError.
   *
   * method is the request's: the API answers 503 when it could not reach its
   * database for a moment, the key neither accepted nor refused, so a GET is
   * safe to send again. The one POST, a download link, is logged against the
   * account each time it is given, so its 503 is thrown at once.
   */
  private async call<T>(method: "GET" | "POST", run: () => Promise<Result<T>>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      let result: Result<T>;
      try {
        result = await run();
      } catch (err) {
        if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
          throw new SkewtapeError(`the request took longer than ${this.timeout} s`);
        }
        throw err;
      }
      const { data, error, response } = result;
      if (response.ok) {
        if (data === undefined) throw new SkewtapeError(`HTTP ${response.status} with no body the client knows`, { status: response.status });
        return data;
      }
      const code = envelopeCode(error);
      const rateLimited = response.status === 429 && (code === "rate_limited" || code === undefined);
      const unavailable = response.status === 503 && method === "GET";
      if ((rateLimited || unavailable) && attempt < this.maxRetries) {
        await this.sleep(retryAfterSeconds(response.headers) ?? 1);
        continue;
      }
      throw errorFromResponse(response.status, response.headers, error);
    }
  }

  /**
   * sk.markets({venue, status, q}) lists markets; sk.markets.get(venue,
   * marketId) reads one. Every filter is the API's, resolved included (true
   * is status ["resolved"], false the three others), so one request per page.
   */
  readonly markets = Object.assign(
    (options: MarketsOptions = {}): Paginated<Market> => {
      const status = marketStatus(options);
      return new Paginated(async (cursor, size) => {
        const query: Query<"/v1/markets"> = {
          venue: options.venue,
          market_id: options.marketId,
          updated_since: iso(options.updatedSince),
          status,
          category: options.category,
          venue_event_id: options.venueEventId,
          close_after: iso(options.closeAfter),
          close_before: iso(options.closeBefore),
          q: options.q,
          sort: options.sort,
          order: options.order,
          limit: size,
          cursor,
        };
        const data = await this.call("GET", () => this.api.GET("/v1/markets", { params: { query } }));
        return { items: data.data, nextCursor: data.next_cursor ?? null };
      }, undefined, options);
    },
    {
      get: (venue: string, marketId: string): Promise<Market> =>
        this.call("GET", () => this.api.GET("/v1/markets/{venue}/{market_id}", { params: { path: { venue, market_id: marketId } } })),
    },
  );

  /** sk.events({minConfidence, resolutionEqual}) lists matched events; sk.events.get(eventId) reads one. */
  readonly events = Object.assign(
    (options: EventsOptions = {}): Paginated<MatchedEvent> => new Paginated(this.eventsPage(options), undefined, options),
    {
      get: (eventId: string): Promise<MatchedEvent> =>
        this.call("GET", () => this.api.GET("/v1/matched_events/{event_id}", { params: { path: { event_id: eventId } } })),
    },
  );

  /** sk.pairs(...) is sk.events(...) kept to the pairs: a pair is a matched event with exactly two active members. sk.pairs.get refuses, as a 404 would, any other. limit counts the events returned; the filter runs here, so each request asks for a whole page of events (pageSize, 100 by default) whatever the limit. */
  readonly pairs = Object.assign(
    (options: EventsOptions = {}): Paginated<MatchedEvent> => new Paginated(this.eventsPage(options), (e) => activeMembers(e) === 2, options),
    {
      get: async (eventId: string): Promise<MatchedEvent> => {
        const event = await this.events.get(eventId);
        const n = activeMembers(event);
        if (n !== 2) throw new NotFoundError(`${eventId} is not a pair: ${n} active members`, { status: 404, code: "not_found" });
        return event;
      },
    },
  );

  private eventsPage(options: EventsOptions): (cursor: string | undefined, size: number) => Promise<Page<MatchedEvent>> {
    return async (cursor, size) => {
      const query: Query<"/v1/matched_events"> = {
        q: options.q,
        min_confidence: options.minConfidence,
        resolution_equal: options.resolutionEqual,
        venue: options.venue,
        status: options.status,
        same_subject: options.sameSubject,
        same_measure: options.sameMeasure,
        same_comparator: options.sameComparator,
        same_threshold: options.sameThreshold,
        same_day: options.sameDay,
        same_time: options.sameTime,
        same_source: options.sameSource,
        same_outcomes: options.sameOutcomes,
        same_void_rules: options.sameVoidRules,
        same_other_terms: options.sameOtherTerms,
        matched_after_resolution: options.matchedAfterResolution,
        sort: options.sort,
        order: options.order,
        limit: size,
        cursor,
      };
      const data = await this.call("GET", () => this.api.GET("/v1/matched_events", { params: { query } }));
      return { items: data.data, nextCursor: data.next_cursor ?? null };
    };
  }

  /** sk.fills({eventId, since}) lists fills from since to until (now by default), maker legs by default. */
  fills(options: FillsOptions): Paginated<Fill> {
    const to = iso(options.until) ?? new Date().toISOString();
    return new Paginated(async (cursor, size) => {
      const query: Query<"/v1/fills"> = {
        venue: options.venue,
        market_id: options.marketId,
        event_id: options.eventId,
        from: iso(options.since) as string,
        to,
        leg: options.leg ?? "maker",
        limit: size,
        cursor,
      };
      const data = await this.call("GET", () => this.api.GET("/v1/fills", { params: { query } }));
      return { items: data.data, nextCursor: data.next_cursor ?? null };
    }, undefined, options);
  }

  /** sk.candles({res, since}) lists candles of one size from since to until. */
  candles(options: CandlesOptions): Paginated<Candle> {
    const to = iso(options.until) ?? new Date().toISOString();
    return new Paginated(async (cursor, size) => {
      const query: Query<"/v1/candles"> = {
        venue: options.venue,
        market_id: options.marketId,
        event_id: options.eventId,
        from: iso(options.since) as string,
        to,
        res: options.res,
        limit: size,
        cursor,
      };
      const data = await this.call("GET", () => this.api.GET("/v1/candles", { params: { query } }));
      return { items: data.data, nextCursor: data.next_cursor ?? null };
    }, undefined, options);
  }

  /** sk.resolutions({venue, marketId, createdSince, resolvedAfter, resolvedBefore}) lists resolution events, of up to 100 markets when marketId is given. */
  resolutions(options: ResolutionsOptions = {}): Paginated<Resolution> {
    return new Paginated(async (cursor, size) => {
      const query: Query<"/v1/resolutions"> = {
        venue: options.venue,
        market_id: options.marketId,
        created_since: iso(options.createdSince),
        resolved_after: iso(options.resolvedAfter),
        resolved_before: iso(options.resolvedBefore),
        sort: options.sort,
        order: options.order,
        limit: size,
        cursor,
      };
      const data = await this.call("GET", () => this.api.GET("/v1/resolutions", { params: { query } }));
      return { items: data.data, nextCursor: data.next_cursor ?? null };
    }, undefined, options);
  }

  /** sk.resolutionLedger({venue, agreement, disputed, reversed, resolvedAfter, resolvedBefore}) lists how each matched event resolved across its venues, latest resolved first; sk.resolutionLedger.get(eventId) reads one with every resolution step of each member market. */
  readonly resolutionLedger = Object.assign(
    (options: ResolutionLedgerOptions = {}): Paginated<ResolutionLedgerEntry> =>
      new Paginated(async (cursor, size) => {
        const query: Query<"/v1/resolution_ledger"> = {
          venue: options.venue,
          agreement: options.agreement,
          disputed: options.disputed,
          reversed: options.reversed,
          resolved_after: iso(options.resolvedAfter),
          resolved_before: iso(options.resolvedBefore),
          limit: size,
          cursor,
        };
        const data = await this.call("GET", () => this.api.GET("/v1/resolution_ledger", { params: { query } }));
        return { items: data.data, nextCursor: data.next_cursor ?? null };
      }, undefined, options),
    {
      get: (eventId: string): Promise<ResolutionLedgerEntry> =>
        this.call("GET", () => this.api.GET("/v1/resolution_ledger/{event_id}", { params: { path: { event_id: eventId } } })),
    },
  );

  /** sk.fees({venue}) lists the fee schedule rows. */
  fees(options: FeesOptions = {}): Paginated<Fee> {
    return new Paginated(async (cursor, size) => {
      const query: Query<"/v1/fees"> = { venue: options.venue, limit: size, cursor };
      const data = await this.call("GET", () => this.api.GET("/v1/fees", { params: { query } }));
      return { items: data.data, nextCursor: data.next_cursor ?? null };
    }, undefined, options);
  }

  /** sk.venues() lists the venues with their rights and flags. */
  async venues(): Promise<Venue[]> {
    const data = await this.call("GET", () => this.api.GET("/v1/venues"));
    return data.data;
  }

  /** sk.quoteContext(eventId) reads a matched event's quote context: its active members' tokens, outcome maps and fee rows (one metered data call). */
  quoteContext(eventId: string): Promise<QuoteContext> {
    return this.call("GET", () => this.api.GET("/v1/quote-context/{event_id}", { params: { path: { event_id: eventId } } }));
  }

  /**
   * sk.quote(eventId, {outcome, side, size}) is the best venue, or split
   * across venues, for size contracts of one outcome once each venue's taker
   * fee is counted, in micro-units: the plan and its legs, every reachable
   * venue alone, the members left out and why, and warnings (rule_mismatch,
   * fee_unknown, partial). One call to Skewtape for the context; the books
   * are read from each venue with a plain fetch that never carries the key.
   * It places nothing. A rule mismatch throws RuleMismatchError unless
   * allowRuleMismatch; no readable book throws VenueUnreachableError.
   */
  async quote(eventId: string, options: QuoteOptions): Promise<QuoteResult> {
    return quoteFromContext(await this.quoteContext(eventId), options);
  }

  /**
   * sk.backtest(trades, {asOf}) replays trades the caller supplies and gives
   * their fee-aware P&L (runBacktest, which this feeds). It is arithmetic on
   * history: it forecasts nothing, suggests no trade and optimises nothing.
   * Unless passed in, it reads the fee rows of the trades' venues, their
   * markets and those markets' resolution events (a request per 100
   * markets), and the history window up to each trade without a price, and
   * up to asOf for a market its resolutions do not settle by then, per
   * market. A candle window starts a candle earlier, since a candle prices a
   * time once it has ended. A backtest whose trades have prices and whose
   * markets are settled reads no history. A window with no row at or before
   * a trade's time is a BacktestError price_missing: widen lookbackSeconds
   * or give the price.
   */
  async backtest(trades: Iterable<Trade>, options: SkBacktestOptions = {}): Promise<BacktestResult> {
    const history = options.history ?? "fills";
    if (history !== "fills" && history !== "candles" && history !== "none") throw new ConfigurationError(`history is fills, candles or none, not ${String(history)}`);
    const candleRes = options.candleRes ?? "1h";
    if (candleRes !== "1m" && candleRes !== "1h" && candleRes !== "1d") throw new ConfigurationError(`candleRes is 1m, 1h or 1d, not ${String(candleRes)}`);
    const list = [...trades];
    const asOf = options.asOf ?? new Date();
    const asOfMicros = parseMicros(asOf, "asOf");
    const lookback = BigInt(Math.round((options.lookbackSeconds ?? 86_400) * 1e6));
    const byVenue = new Map<string, string[]>();
    for (const t of list) {
      const ids = byVenue.get(t.venue) ?? [];
      if (!ids.includes(t.market_id)) ids.push(t.market_id);
      byVenue.set(t.venue, ids);
    }
    let fees = options.fees;
    if (fees === undefined) {
      const rows: FeeRowInput[] = [];
      for (const venue of byVenue.keys()) rows.push(...((await this.fees({ venue }).toArray()) as unknown as FeeRowInput[]));
      fees = rows;
    }
    let markets = options.markets ? [...options.markets] : undefined;
    if (markets === undefined) {
      markets = [];
      for (const [venue, ids] of byVenue) {
        for (let start = 0; start < ids.length; start += 100) {
          markets.push(...((await this.markets({ venue, marketId: ids.slice(start, start + 100) }).toArray()) as unknown as Array<Record<string, unknown>>));
        }
      }
    }
    let resolutions = options.resolutions;
    if (resolutions === undefined) {
      const rows: Array<Record<string, unknown>> = [];
      for (const [venue, ids] of byVenue) {
        for (let start = 0; start < ids.length; start += 100) {
          rows.push(...((await this.resolutions({ venue, marketId: ids.slice(start, start + 100), pageSize: 1000 }).toArray()) as unknown as Array<Record<string, unknown>>));
        }
      }
      resolutions = rows;
    }
    const resolutionRows = [...resolutions];
    let fills = options.fills;
    let candles = options.candles;
    if (history !== "none" && (history === "fills" ? fills : candles) === undefined) {
      const rows: Array<Record<string, unknown>> = [];
      const bucket = history === "candles" ? CANDLE_MICROS[candleRes]! : 0n;
      for (const [venue, ids] of byVenue) {
        for (const marketId of ids) {
          const times = list
            .filter((t) => t.venue === venue && t.market_id === marketId && (t.price === undefined || t.price === null) && (t.notional_raw === undefined || t.notional_raw === null))
            .map((t) => parseMicros(t.ts, "trade ts"));
          const own = resolutionRows.filter((r) => r.venue === venue && r.market_id === marketId);
          if (!settledAt(own, asOf)) times.push(asOfMicros);
          for (const [since, until] of windows(times, lookback + bucket)) {
            const page =
              history === "fills"
                ? await this.fills({ venue, marketId, since: dateOf(since), until: dateOf(until) }).toArray()
                : await this.candles({ res: candleRes, venue, marketId, since: dateOf(since), until: dateOf(until) }).toArray();
            rows.push(...(page as unknown as Array<Record<string, unknown>>));
          }
        }
      }
      if (history === "fills") fills = rows;
      else candles = rows;
    }
    return runBacktest(list, {
      asOf,
      fees,
      markets,
      resolutions: resolutionRows,
      fills: fills ?? [],
      candles: candles ?? [],
      prefer: history === "candles" ? "candles" : "fills",
      ...(options.voidPayout !== undefined ? { voidPayout: options.voidPayout } : {}),
      ...(options.onMissingFee !== undefined ? { onMissingFee: options.onMissingFee } : {}),
    });
  }

  /**
   * sk.stream({topics}) is the live feed (Builder and Pro), an async iterable
   * of the server's messages that reconnects by itself: it resumes from the
   * last seq it yielded, so nothing is missed or sent twice, and drops a
   * trade it already yielded. venues, markets and events filter as the feed's
   * subscribe does; resumeFrom starts from a seq kept earlier; maxReconnects
   * bounds the failed connections in a row. It uses the platform's WebSocket;
   * on Node 20 pass one (the ws package's): {WebSocket}.
   */
  stream(options: StreamOptions): Stream {
    // The client's own sleep only when one was given (tests): the stream's
    // default is a timer close() clears.
    return new Stream(feedUrl(this.baseUrl), this.#apiKey, options, this.userSleep);
  }

  /**
   * sk.kalshi() is the optional live Kalshi client, under the user's own
   * Kalshi membership ({accessKey, privateKey} sign its calls; without them
   * they are public requests). It calls Kalshi's host from this machine and
   * shares nothing with this client, not the API key. It is a reading of the
   * live venue; Kalshi data is not available from skewtape at the moment.
   */
  kalshi(options: KalshiOptions = {}): Kalshi {
    return new Kalshi(options);
  }

  /** sk.route: an unsigned order with your own code or fee (route.ts); it sends nothing, the API key included. */
  readonly route = route;
  /** sk.geoblock: the venues' own checks (geoblock.ts); they never send the API key. */
  readonly geoblock = geoblock;

  /**
   * The History snapshot and the monthly deltas, file by file, with an API key
   * on the Builder or Pro plan (a History purchase downloads from the
   * dashboard; a key on Free or History is a ForbiddenPlanError naming
   * builder):
   * - sk.download.bundles() lists the bundles the account may download, each
   *   with its files' paths, sizes and sha256 (GET /v1/bundles);
   * - sk.download.url(bundle, path) is a file's link, valid for an hour and
   *   logged against the account (POST /v1/downloads/{bundle}/url);
   * - sk.download.file(bundle, path, dest) fetches that link to dest, resuming
   *   a partial download and checking the sha256;
   * - sk.download.bundle(bundle, folder) does that for every file, skipping
   *   those already there, then checks the folder against its
   *   CHECKSUMS.sha256;
   * - sk.download(url, dest, {sha256}) fetches a link already in hand, such as
   *   one the dashboard gave, and sk.download.verify(folder) checks a folder.
   * A link carries no key: files are fetched with a plain fetch (options.fetch
   * to pass one), so the file host never sees the API key.
   */
  readonly download = Object.assign(
    (url: string, dest: string, options: DownloadOptions = {}): Promise<string> => downloadFile(url, dest, options),
    {
      verify: (folder: string): Promise<string[]> => verifyChecksums(folder),
      bundles: async (): Promise<Bundle[]> => (await this.call("GET", () => this.api.GET("/v1/bundles"))).bundles,
      url: (bundle: string, path: string): Promise<DownloadURL> =>
        this.call("POST", () => this.api.POST("/v1/downloads/{bundle}/url", { params: { path: { bundle } }, body: { path } })),
      file: async (bundle: string, path: string, dest: string, options: DownloadOptions = {}): Promise<string> => {
        const sha256 = options.sha256 ?? (await this.bundleFile(bundle, path)).sha256;
        if (await holds(dest, sha256)) return dest;
        const link = await this.download.url(bundle, path);
        return downloadFile(link.url, dest, { ...options, sha256 });
      },
      bundle: async (bundle: string, folder: string, options: BundleDownloadOptions = {}): Promise<string> => {
        const root = resolve(folder);
        for (const f of (await this.findBundle(bundle)).files) {
          const dest = resolve(root, f.path);
          if (!dest.startsWith(root + sep)) throw new SkewtapeError(`${bundle} lists ${f.path}, a path outside the folder`);
          const progress = options.onProgress;
          await this.download.file(bundle, f.path, dest, {
            sha256: f.sha256,
            fetch: options.fetch,
            onProgress: progress && ((done, total) => progress(f.path, done, total)),
          });
        }
        await verifyChecksums(root);
        return root;
      },
    },
  );

  private async findBundle(bundle: string): Promise<Bundle> {
    const found = (await this.download.bundles()).find((b) => b.id === bundle);
    if (!found) throw new NotFoundError(`${bundle} is not among the bundles this account may download`, { status: 404 });
    return found;
  }

  private async bundleFile(bundle: string, path: string): Promise<BundleFile> {
    const found = (await this.findBundle(bundle)).files.find((f) => f.path === path);
    if (!found) throw new NotFoundError(`${bundle} lists no file ${path}`, { status: 404 });
    return found;
  }
}
