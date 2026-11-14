/**
 * The facade: sk.markets, sk.events (and sk.events.get), sk.pairs, sk.fills,
 * sk.candles, sk.resolutions, sk.fees, sk.venues and sk.download, over the
 * openapi-fetch client typed by the generated schema. Lists come back as a
 * Paginated: iterate (for await) for every item across pages, .pages() for
 * the pages themselves, .first() for the first item. A 429 rate_limited is
 * retried with the server's Retry-After; every other error, a quota_exceeded
 * 429 included, is a SkewtapeError with the envelope's fields, thrown at once.
 */

import createOpenapiClient from "openapi-fetch";

import { downloadFile, verifyChecksums, type DownloadOptions } from "./download.js";
import { ConfigurationError, NotFoundError, SkewtapeError, errorFromResponse, retryAfterSeconds } from "./errors.js";
import type { components, paths } from "./generated/schema.js";
import { VERSION } from "./version.js";

export const DEFAULT_BASE_URL = "https://api.skewtape.com";
export const ENV_API_KEY = "SKEWTAPE_API_KEY";

type Schemas = components["schemas"];
export type Market = Schemas["Market"];
export type MatchedEvent = Schemas["MatchedEvent"];
export type MatchedEventMember = Schemas["MatchedEventMember"];
export type Fill = Schemas["Fill"];
export type Candle = Schemas["Candle"];
export type Resolution = Schemas["Resolution"];
export type Fee = Schemas["Fee"];
export type Venue = Schemas["Venue"];

type Query<P extends keyof paths> = paths[P] extends { get: { parameters: { query?: infer Q } } } ? NonNullable<Q> : never;

/** One page of a list: its items and the cursor of the next page, null on the last. */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/**
 * A list the API pages: for await yields every item, fetching each page as
 * the one before runs out. Nothing is fetched until it is iterated.
 */
export class Paginated<T> implements AsyncIterable<T> {
  constructor(
    private readonly fetchPage: (cursor?: string) => Promise<Page<T>>,
    private readonly keep?: (item: T) => boolean,
  ) {}

  /** The pages as the API returns them; a client-side filter (markets resolved, pairs) applies to each. */
  async *pages(): AsyncGenerator<Page<T>, void, undefined> {
    let cursor: string | undefined;
    for (;;) {
      let page = await this.fetchPage(cursor);
      if (this.keep) page = { items: page.items.filter(this.keep), nextCursor: page.nextCursor };
      yield page;
      if (!page.nextCursor) return;
      cursor = page.nextCursor;
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
    for await (const page of this.pages()) yield* page.items;
  }

  /** The first item, or undefined when there is none. */
  async first(): Promise<T | undefined> {
    for await (const item of this) return item;
    return undefined;
  }

  /** Every item, in one array. */
  async toArray(): Promise<T[]> {
    const out: T[] = [];
    for await (const item of this) out.push(item);
    return out;
  }
}

export interface SkewtapeOptions {
  /** The API key; SKEWTAPE_API_KEY when left out. */
  apiKey?: string;
  baseUrl?: string;
  /** How many times a 429 rate_limited is retried, after the server's Retry-After. Three by default. */
  maxRetries?: number;
  /** How long one request may take, in seconds; 30 by default. A request past it throws a SkewtapeError. */
  timeout?: number;
  /** The fetch to use; the global one by default. */
  fetch?: typeof fetch;
  /** How to wait, in seconds; a timer by default. Tests inject their own. */
  sleep?: (seconds: number) => Promise<void>;
}

export interface MarketsOptions {
  venue?: string;
  marketId?: string[];
  updatedSince?: Date | string;
  /**
   * Keeps the markets whose status is (or is not) resolved; applied on the
   * client, so every page is still fetched, each a metered call: pass a venue
   * or marketId with it. TODO(decision): a server-side status filter on
   * /v1/markets would make it one request per page of results.
   */
  resolved?: boolean;
  limit?: number;
}

export interface EventsOptions {
  minConfidence?: number;
  resolutionEqual?: boolean;
  venue?: string;
  status?: "approved" | "needs_rereview" | "retired";
  limit?: number;
}

export interface FillsOptions {
  since: Date | string;
  /** Now by default. */
  until?: Date | string;
  venue?: string;
  marketId?: string;
  eventId?: string;
  /** maker by default. */
  leg?: "maker" | "taker" | "all";
  limit?: number;
}

export interface CandlesOptions {
  res: "1m" | "1h" | "1d";
  since: Date | string;
  until?: Date | string;
  venue?: string;
  marketId?: string;
  eventId?: string;
  limit?: number;
}

export interface ResolutionsOptions {
  venue?: string;
  createdSince?: Date | string;
  limit?: number;
}

export interface FeesOptions {
  venue?: string;
  limit?: number;
}

function iso(v: Date | string | undefined): string | undefined {
  return v instanceof Date ? v.toISOString() : v;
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

  constructor(options: SkewtapeOptions = {}) {
    const key = options.apiKey ?? process.env[ENV_API_KEY] ?? "";
    if (!key) throw new ConfigurationError(`no API key: pass apiKey or set ${ENV_API_KEY}`);
    if (options.maxRetries !== undefined && options.maxRetries < 0) throw new ConfigurationError("maxRetries must not be negative");
    if (options.timeout !== undefined && !(options.timeout > 0)) throw new ConfigurationError("timeout is seconds, above zero");
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.maxRetries = options.maxRetries ?? 3;
    this.timeout = options.timeout ?? 30;
    this.sleep = options.sleep ?? defaultSleep;
    this.api = createOpenapiClient<paths>({
      baseUrl: this.baseUrl,
      fetch: withTimeout(options.fetch ?? fetch, this.timeout),
      headers: { "X-API-Key": key, "User-Agent": `skewtape-ts/${VERSION}` },
    });
  }

  /**
   * Run one request: a 429 whose envelope says rate_limited (or carries no
   * envelope, as a proxy's would) retried up to maxRetries times after the
   * server's Retry-After (one second without it); a 2xx returned as parsed;
   * anything else, a quota_exceeded 429 included, thrown at once from the
   * error envelope. A request past the timeout is a SkewtapeError.
   */
  private async call<T>(run: () => Promise<Result<T>>): Promise<T> {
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
      if (response.status === 429 && (code === "rate_limited" || code === undefined) && attempt < this.maxRetries) {
        await this.sleep(retryAfterSeconds(response.headers) ?? 1);
        continue;
      }
      throw errorFromResponse(response.status, response.headers, error);
    }
  }

  /** sk.markets({venue, resolved}) lists markets; sk.markets.get(venue, marketId) reads one. */
  readonly markets = Object.assign(
    (options: MarketsOptions = {}): Paginated<Market> =>
      new Paginated(
        async (cursor) => {
          const query: Query<"/v1/markets"> = {
            venue: options.venue,
            market_id: options.marketId,
            updated_since: iso(options.updatedSince),
            limit: options.limit ?? 100,
            cursor,
          };
          const data = await this.call(() => this.api.GET("/v1/markets", { params: { query } }));
          return { items: data.data, nextCursor: data.next_cursor ?? null };
        },
        options.resolved === undefined ? undefined : (m) => (m.status === "resolved") === options.resolved,
      ),
    {
      get: (venue: string, marketId: string): Promise<Market> =>
        this.call(() => this.api.GET("/v1/markets/{venue}/{market_id}", { params: { path: { venue, market_id: marketId } } })),
    },
  );

  /** sk.events({minConfidence, resolutionEqual}) lists matched events; sk.events.get(eventId) reads one. */
  readonly events = Object.assign(
    (options: EventsOptions = {}): Paginated<MatchedEvent> => new Paginated(this.eventsPage(options)),
    {
      get: (eventId: string): Promise<MatchedEvent> =>
        this.call(() => this.api.GET("/v1/matched_events/{event_id}", { params: { path: { event_id: eventId } } })),
    },
  );

  /** sk.pairs(...) is sk.events(...) kept to the pairs: a pair is a matched event with exactly two active members. sk.pairs.get refuses, as a 404 would, any other. */
  readonly pairs = Object.assign(
    (options: EventsOptions = {}): Paginated<MatchedEvent> => new Paginated(this.eventsPage(options), (e) => activeMembers(e) === 2),
    {
      get: async (eventId: string): Promise<MatchedEvent> => {
        const event = await this.events.get(eventId);
        const n = activeMembers(event);
        if (n !== 2) throw new NotFoundError(`${eventId} is not a pair: ${n} active members`, { status: 404, code: "not_found" });
        return event;
      },
    },
  );

  private eventsPage(options: EventsOptions): (cursor?: string) => Promise<Page<MatchedEvent>> {
    return async (cursor) => {
      const query: Query<"/v1/matched_events"> = {
        min_confidence: options.minConfidence,
        resolution_equal: options.resolutionEqual,
        venue: options.venue,
        status: options.status,
        limit: options.limit ?? 100,
        cursor,
      };
      const data = await this.call(() => this.api.GET("/v1/matched_events", { params: { query } }));
      return { items: data.data, nextCursor: data.next_cursor ?? null };
    };
  }

  /** sk.fills({eventId, since}) lists fills from since to until (now by default), maker legs by default. */
  fills(options: FillsOptions): Paginated<Fill> {
    const to = iso(options.until) ?? new Date().toISOString();
    return new Paginated(async (cursor) => {
      const query: Query<"/v1/fills"> = {
        venue: options.venue,
        market_id: options.marketId,
        event_id: options.eventId,
        from: iso(options.since) as string,
        to,
        leg: options.leg ?? "maker",
        limit: options.limit ?? 100,
        cursor,
      };
      const data = await this.call(() => this.api.GET("/v1/fills", { params: { query } }));
      return { items: data.data, nextCursor: data.next_cursor ?? null };
    });
  }

  /** sk.candles({res, since}) lists candles of one size from since to until. */
  candles(options: CandlesOptions): Paginated<Candle> {
    const to = iso(options.until) ?? new Date().toISOString();
    return new Paginated(async (cursor) => {
      const query: Query<"/v1/candles"> = {
        venue: options.venue,
        market_id: options.marketId,
        event_id: options.eventId,
        from: iso(options.since) as string,
        to,
        res: options.res,
        limit: options.limit ?? 100,
        cursor,
      };
      const data = await this.call(() => this.api.GET("/v1/candles", { params: { query } }));
      return { items: data.data, nextCursor: data.next_cursor ?? null };
    });
  }

  /** sk.resolutions({venue, createdSince}) lists resolution events. */
  resolutions(options: ResolutionsOptions = {}): Paginated<Resolution> {
    return new Paginated(async (cursor) => {
      const query: Query<"/v1/resolutions"> = { venue: options.venue, created_since: iso(options.createdSince), limit: options.limit ?? 100, cursor };
      const data = await this.call(() => this.api.GET("/v1/resolutions", { params: { query } }));
      return { items: data.data, nextCursor: data.next_cursor ?? null };
    });
  }

  /** sk.fees({venue}) lists the fee schedule rows. */
  fees(options: FeesOptions = {}): Paginated<Fee> {
    return new Paginated(async (cursor) => {
      const query: Query<"/v1/fees"> = { venue: options.venue, limit: options.limit ?? 100, cursor };
      const data = await this.call(() => this.api.GET("/v1/fees", { params: { query } }));
      return { items: data.data, nextCursor: data.next_cursor ?? null };
    });
  }

  /** sk.venues() lists the venues with their rights and flags. */
  async venues(): Promise<Venue[]> {
    const data = await this.call(() => this.api.GET("/v1/venues"));
    return data.data;
  }

  /**
   * sk.download(url, dest, {sha256}) fetches a bundle file, resuming a partial
   * download and checking its sha256, through a plain fetch so the file host
   * never sees the API key; sk.download.verify(folder) checks a bundle folder
   * against its CHECKSUMS.sha256.
   */
  readonly download = Object.assign(
    (url: string, dest: string, options: DownloadOptions = {}): Promise<string> => downloadFile(url, dest, options),
    { verify: (folder: string): Promise<string[]> => verifyChecksums(folder) },
  );
}
