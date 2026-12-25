/**
 * sk.stream: the live feed (GET /v1/feed, a WebSocket) as an async iterable
 * that reconnects by itself (ADR-0013: the SDK handles reconnects). The
 * Python client's sk.stream does the same, rule for rule.
 *
 *   for await (const msg of sk.stream({ topics: ["trades"], venues: ["limitless"] })) {
 *     if (msg.op === "event" && msg.kind === "trade") ...
 *   }
 *
 * It yields the server's messages of interest: every `event` (the feed's own
 * `gap` notices included), `snapshot`, `resync`, and the `error`s that leave
 * the connection running (a topic a plan change took away, a subscription
 * replaced). It handles the rest: it sends the key as the first message (so
 * a browser, which cannot set headers, works too), subscribes, and on a
 * reconnect subscribes again with resume_from set to the last seq it
 * yielded, or before any event the seq the first connection's hello or a
 * close reason (resume_from=N) gave, so a quiet stream misses nothing; it
 * reconnects on the codes the feed says to reconnect on, at once on a
 * `reconnect` notice, and after a wait that doubles from 1 s to 30 s, with
 * jitter, when a connection fails; it pings every heartbeat_seconds and
 * reconnects when nothing comes back for two of them; it drops a trade it
 * already yielded, by (venue, tx_hash, log_index), and in a trades_batch the
 * fills already yielded, and forgets a trade's identity on its
 * trade_withdrawn; it leaves a topic a plan change took away out of the next
 * subscription; it throws on what reconnecting cannot fix (a bad key, a plan
 * without the feed or the topic, the connection limit on a first connection
 * or for two minutes on a reconnect, a refused subscription, a message the
 * server could not read). It holds at most MAX_BUFFERED messages the loop
 * has not taken: past that it reconnects from the last seq yielded, as the
 * server's slow-reader close would. The key is a private field: inspecting
 * or logging the stream does not show it.
 *
 * It uses the platform's WebSocket (browsers, Node 22 and later, Deno, Bun);
 * on Node 20 pass one, for example the ws package's: sk.stream({ ..., WebSocket }).
 */
import {
  AuthenticationError,
  BlockedError,
  ConfigurationError,
  ForbiddenPlanError,
  InvalidRequestError,
  SkewtapeError,
} from "./errors.js";

export const FEED_PATH = "/v1/feed";

/** A server message, as docs/public/feed.md gives it. */
export type FeedMessage = { op: string; [field: string]: unknown };

/**
 * What the stream needs of a WebSocket: the WHATWG interface. The handlers'
 * events are typed loosely so the platform's WebSocket and the ws package's
 * both fit as they are; the stream reads data, code and reason alone.
 */
export interface FeedSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /* eslint-disable @typescript-eslint/no-explicit-any */
  onopen: ((ev: any) => void) | null;
  onmessage: ((ev: any) => void) | null;
  onclose: ((ev: any) => void) | null;
  onerror: ((ev: any) => void) | null;
  /* eslint-enable @typescript-eslint/no-explicit-any */
}

export type FeedSocketConstructor = new (url: string) => FeedSocket;

export interface StreamOptions {
  topics: string[];
  venues?: string[];
  markets?: { venue: string; market_id: string }[];
  events?: string[];
  /** A seq kept earlier: the feed replays the events after it. */
  resumeFrom?: number;
  /** Failed connections in a row before the stream gives up; none by default. */
  maxReconnects?: number;
  /** A WebSocket constructor, where the platform has none (Node 20). */
  WebSocket?: FeedSocketConstructor;
}

/** Close codes reconnecting cannot fix; every other end reconnects. */
const FATAL_CLOSES: Record<number, new (message: string, fields?: { code?: string }) => SkewtapeError> = {
  4001: AuthenticationError,
  4003: ForbiddenPlanError,
  4008: ForbiddenPlanError,
  4029: AuthenticationError,
  4400: InvalidRequestError,
  1009: InvalidRequestError,
};

/** Error codes that end the stream: the subscription cannot run as it is. */
const FATAL_ERRORS: Record<string, new (message: string, fields?: { code?: string; docsUrl?: string; upgradeUrl?: string }) => SkewtapeError> = {
  unauthorized: AuthenticationError,
  lookup_rate_limited: AuthenticationError,
  plan_no_feed: ForbiddenPlanError,
  connection_limit: ForbiddenPlanError,
  venue_blocked: BlockedError,
  invalid_subscription: InvalidRequestError,
  unknown_op: InvalidRequestError,
  bad_message: InvalidRequestError,
};
/**
 * Error codes that end the stream when they answer a connection's first
 * subscribe: nothing runs on it. topic_not_in_plan later is a topic a plan
 * change took away, and the others go on.
 */
const FIRST_SUBSCRIBE_FATAL: Record<string, new (message: string, fields?: { code?: string; docsUrl?: string; upgradeUrl?: string }) => SkewtapeError> = {
  topic_not_in_plan: ForbiddenPlanError,
  unknown_plan: ForbiddenPlanError,
  unknown_topic: InvalidRequestError,
};
const RECONNECT_ERRORS = new Set(["slow_consumer", "connection_expired", "internal"]);

const BACKOFF_FIRST = 1;
const BACKOFF_MAX = 30;
/** How long a reconnect refused for the connection limit is tried again (s): a moved connection can count for 90 s. */
const LIMIT_RETRY = 120;
/** The heartbeat when hello gives none (s). */
const HEARTBEAT_DEFAULT = 30;
/** Messages received and not yet taken by the loop, at most. */
export const MAX_BUFFERED = 10_000;
/** How many trade identities are remembered. */
export const DEDUPE_TRADES = 100_000;

/** The feed's WebSocket URL for an API base URL: https to wss, http to ws. */
export function feedUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  if (base.startsWith("https://")) return "wss://" + base.slice("https://".length) + FEED_PATH;
  if (base.startsWith("http://")) return "ws://" + base.slice("http://".length) + FEED_PATH;
  throw new ConfigurationError(`baseUrl ${JSON.stringify(baseUrl)} is not http or https`);
}

type Item =
  | { kind: "message"; msg: FeedMessage }
  | { kind: "unreadable"; text: string }
  | { kind: "close"; code: number; reason: string }
  | { kind: "open" }
  | { kind: "stale" }
  | { kind: "overflow" };

class Reconnect {
  constructor(
    readonly atOnce: boolean,
    readonly cause?: unknown,
  ) {}
}

/** One subscription to the live feed, across as many connections as it takes. */
export class Stream implements AsyncIterable<FeedMessage> {
  /** The seq of the last event yielded, or the resumeFrom given. */
  lastSeq: number | undefined;
  hello: FeedMessage | undefined;
  subscribed: FeedMessage | undefined;
  readonly #apiKey: string;
  private readonly subscription: Record<string, unknown> & { topics: string[] };
  private readonly seen = new Map<string, true>();
  private socket: FeedSocket | undefined;
  private closed = false;
  private wake: (() => void) | undefined;
  /** Where to resume when no event was yielded since: the first hello's seq, raised by a close reason's or a resync's. */
  private floor: number | undefined;
  private failures = 0;
  /** A connection of this stream was subscribed once: a connection limit after it may be its own moved connection. */
  private worked = false;
  private limitedSince: number | undefined;
  private readonly closedSignal: Promise<void>;
  /** Ends the timer of a wait in progress (pause), at once. */
  private endPause: (() => void) | undefined;
  private signalClosed: () => void = () => undefined;

  constructor(
    readonly url: string,
    apiKey: string,
    options: StreamOptions,
    /** A sleep for tests; none is a timer close() clears. */
    private readonly sleep?: (seconds: number) => Promise<void>,
    private readonly jitter: () => number = Math.random,
    private readonly now: () => number = Date.now,
  ) {
    this.#apiKey = apiKey;
    this.closedSignal = new Promise((r) => (this.signalClosed = r));
    if (!options.topics?.length) throw new ConfigurationError("sk.stream needs at least one topic");
    if (options.maxReconnects !== undefined && options.maxReconnects < 0) throw new ConfigurationError("maxReconnects must not be negative");
    const WS = options.WebSocket ?? (globalThis as { WebSocket?: FeedSocketConstructor }).WebSocket;
    if (!WS) throw new ConfigurationError("this platform has no WebSocket: pass one, sk.stream({ ..., WebSocket })");
    this.WS = WS;
    this.maxReconnects = options.maxReconnects;
    this.subscription = { op: "subscribe", topics: [...options.topics] };
    if (options.venues?.length) this.subscription.venues = [...options.venues];
    if (options.markets?.length) this.subscription.markets = options.markets.map((m) => ({ ...m }));
    if (options.events?.length) this.subscription.events = [...options.events];
    this.lastSeq = options.resumeFrom;
  }

  private readonly WS: FeedSocketConstructor;
  private readonly maxReconnects: number | undefined;

  /** Ends the stream: the connection closes, a wait ends, and iteration stops. */
  close(): void {
    this.closed = true;
    this.socket?.close(1000, "closed by the client");
    this.wake?.();
    this.endPause?.();
    this.signalClosed();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<FeedMessage> {
    let reason = "closed by the client";
    try {
      while (!this.closed) {
        const items: Item[] = [];
        const socket = new this.WS(this.url);
        this.socket = socket;
        let lastHeard = Date.now(); // the heartbeat runs on real timers, so on the real clock
        let beat: ReturnType<typeof setInterval> | undefined;
        socket.onopen = () => this.push(items, { kind: "open" });
        socket.onmessage = (ev: { data: unknown }) => {
          lastHeard = Date.now();
          if (items.length >= MAX_BUFFERED) {
            // The loop fell behind: stop reading, hand it what is held, then
            // reconnect from the last seq yielded.
            socket.onmessage = null;
            this.push(items, { kind: "overflow" });
            return;
          }
          const text = typeof ev.data === "string" ? ev.data : String(ev.data);
          const msg = parse(text);
          if (msg?.op === "hello" && beat === undefined) {
            const every = typeof msg.heartbeat_seconds === "number" && msg.heartbeat_seconds > 0 ? msg.heartbeat_seconds : HEARTBEAT_DEFAULT;
            // A ping every heartbeat; a socket silent for two is dead, even
            // with no close event (a sleep, a NAT timeout).
            beat = setInterval(() => {
              if (Date.now() - lastHeard > 2 * every * 1000) {
                this.push(items, { kind: "stale" });
                return;
              }
              try {
                socket.send(JSON.stringify({ op: "ping" }));
              } catch {
                // closing: its close event follows
              }
            }, every * 1000);
          }
          this.push(items, msg ? { kind: "message", msg } : { kind: "unreadable", text });
        };
        socket.onclose = (ev: { code: number; reason: string }) => this.push(items, { kind: "close", code: ev.code, reason: String(ev.reason) });
        socket.onerror = () => undefined; // the close that follows says what happened
        try {
          for await (const msg of this.session(socket, items)) {
            if (this.closed) return;
            // Data ends a run of failures; a refusal told to the caller (replay_limited) does not.
            if (msg.op !== "error") this.failures = 0;
            yield msg;
          }
          return; // closed by the client
        } catch (err) {
          if (!(err instanceof Reconnect)) {
            reason = "the stream ended";
            throw err;
          }
          if (!err.atOnce) await this.wait(err.cause);
        } finally {
          if (beat !== undefined) clearInterval(beat);
          socket.onopen = socket.onmessage = socket.onclose = null;
          try {
            socket.close(1000, this.closed ? "closed by the client" : reason === "the stream ended" ? reason : "reconnecting");
          } catch {
            // already closed
          }
          this.socket = undefined;
        }
      }
    } finally {
      this.closed = true;
      this.signalClosed();
    }
  }

  /**
   * Waits seconds, or less when close() runs. With no sleep given, the wait
   * is a timer close() clears, so a closed stream keeps no timer pending
   * and the process can exit.
   */
  private async pause(seconds: number): Promise<void> {
    if (this.sleep !== undefined) {
      await Promise.race([this.sleep(seconds), this.closedSignal]);
      return;
    }
    if (this.closed) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, seconds * 1000);
      function done(): void {
        clearTimeout(timer);
        resolve();
      }
      this.endPause = done;
    });
    this.endPause = undefined;
  }

  private push(items: Item[], item: Item): void {
    items.push(item);
    this.wake?.();
  }

  private async next(items: Item[]): Promise<Item | undefined> {
    while (items.length === 0) {
      if (this.closed) return undefined;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = undefined;
    }
    return items.shift();
  }

  private async wait(cause: unknown): Promise<void> {
    this.failures += 1;
    const failures = this.failures;
    if (this.maxReconnects !== undefined && failures > this.maxReconnects) {
      throw new SkewtapeError(`the live feed did not answer after ${failures} tries: ${String(cause)}`);
    }
    const delay = Math.min(BACKOFF_FIRST * 2 ** (failures - 1), BACKOFF_MAX);
    await this.pause(delay * (0.5 + 0.5 * this.jitter()));
  }

  /**
   * Where the stream would resume: the last seq yielded, or its position
   * before its first event or past a resync, the later of the two. Keep
   * this one, not lastSeq, to go on later with sk.stream({ ..., resumeFrom }).
   */
  get resumeFrom(): number | undefined {
    if (this.lastSeq === undefined) return this.floor;
    if (this.floor === undefined) return this.lastSeq;
    return Math.max(this.lastSeq, this.floor);
  }

  private raiseFloor(seq: number): void {
    if (this.floor === undefined || seq > this.floor) this.floor = seq;
  }

  /** Whether a connection limit is tried again: on a reconnect, for LIMIT_RETRY after the first refusal. */
  private limitRetry(): boolean {
    if (!this.worked) return false;
    const now = this.now();
    if (this.limitedSince === undefined) this.limitedSince = now;
    return now - this.limitedSince < LIMIT_RETRY * 1000;
  }

  private sendSubscribe(socket: FeedSocket): void {
    const msg: Record<string, unknown> = { ...this.subscription };
    const resume = this.resumeFrom;
    if (resume !== undefined) msg.resume_from = resume;
    socket.send(JSON.stringify(msg));
  }

  private async *session(socket: FeedSocket, items: Item[]): AsyncGenerator<FeedMessage> {
    let subscribed = false;
    let sent = false;
    for (;;) {
      const item = await this.next(items);
      if (item === undefined || this.closed) return; // closed by the client: lastSeq stays the last event yielded
      if (item.kind === "open") {
        socket.send(JSON.stringify({ op: "auth", key: this.#apiKey }));
        continue;
      }
      if (item.kind === "stale") throw new Reconnect(false, "no message for two heartbeats");
      if (item.kind === "overflow") throw new Reconnect(false, `more than ${MAX_BUFFERED} messages not yet read`);
      if (item.kind === "unreadable") {
        throw new SkewtapeError(`the live feed sent a message this client cannot read: ${item.text.slice(0, 200)}`);
      }
      if (item.kind === "close") {
        if (this.closed) return;
        // A close reason's seq is this connection's position: trusted only
        // once its subscription ran (a refused or unread subscribe leaves it
        // at the hello's head, past events never delivered).
        const resume = /resume_from=(\d+)/.exec(item.reason);
        if (resume && subscribed) this.raiseFloor(Number(resume[1]));
        if (item.code === 4008 && this.limitRetry()) throw new Reconnect(false, `closed with 4008 ${item.reason}`);
        const cls = FATAL_CLOSES[item.code];
        if (cls) throw new cls(`the live feed closed the connection (${item.code}): ${item.reason}`, { code: String(item.code) });
        throw new Reconnect(false, `closed with ${item.code} ${item.reason}`);
      }
      const msg = item.msg;
      switch (msg.op) {
        case "hello":
          this.hello = msg;
          if (!sent) {
            this.sendSubscribe(socket);
            sent = true;
          }
          // The first connection subscribes from now; a later one, before any event, from this seq.
          if (this.lastSeq === undefined && this.floor === undefined && typeof msg.seq === "number") this.floor = msg.seq;
          break;
        case "subscribed":
          subscribed = true;
          this.subscribed = msg;
          // A connection that works ends a run of failures.
          this.failures = 0;
          this.worked = true;
          this.limitedSince = undefined;
          break;
        case "event": {
          const out = this.event(msg);
          if (out) yield out;
          break;
        }
        case "snapshot":
          yield msg;
          break;
        case "resync":
          // What came before head cannot be replayed: resume past it.
          if (typeof msg.head === "number") this.raiseFloor(msg.head);
          yield msg;
          break;
        case "reconnect": {
          // The notice's seq is this connection's position: trusted only once its subscription ran.
          const resume = msg.resume_from;
          if (subscribed && typeof resume === "number") this.raiseFloor(resume);
          throw new Reconnect(true);
        }
        case "error": {
          const code = typeof msg.code === "string" ? msg.code : "";
          const text = typeof msg.message === "string" ? msg.message : code;
          if (code === "connection_limit" && this.limitRetry()) throw new Reconnect(false, text);
          const firstFatal = subscribed ? undefined : FIRST_SUBSCRIBE_FATAL[code];
          if (FATAL_ERRORS[code] || firstFatal) {
            const cls = FATAL_ERRORS[code] ?? firstFatal ?? ForbiddenPlanError;
            throw new cls(text, { code, docsUrl: str(msg.docs_url), upgradeUrl: str(msg.upgrade_url) });
          }
          if (code === "replay_limited") {
            // Told before the wait, which can last most of an hour: the
            // message names it. Refusals in a row count toward maxReconnects.
            yield msg;
            this.failures += 1;
            if (this.maxReconnects !== undefined && this.failures > this.maxReconnects) {
              throw new SkewtapeError(`the live feed refused ${this.failures} replays in a row: ${text}`, { code });
            }
            const wait = /in (\d+) seconds/.exec(text);
            await this.pause(wait ? Number(wait[1]) : BACKOFF_FIRST);
            if (this.closed) return;
            this.sendSubscribe(socket);
            break;
          }
          if (code === "not_ready") {
            // No wait is named: the failure backoff, with jitter, so a new
            // instance's clients do not come back in lockstep.
            await this.wait(text);
            if (this.closed) return;
            this.sendSubscribe(socket);
            break;
          }
          if (RECONNECT_ERRORS.has(code)) throw new Reconnect(false, text);
          if (code === "topic_not_in_plan") {
            // The server dropped the topic and kept the others: the next connection subscribes without it.
            const lost = /^topic (\w+) needs/.exec(text)?.[1];
            const topics = this.subscription.topics;
            if (lost !== undefined && topics.includes(lost) && topics.length > 1) this.subscription.topics = topics.filter((t) => t !== lost);
          }
          // superseded, a topic a plan change took away, and codes this
          // version does not know: the connection goes on, and the caller is told.
          yield msg;
          break;
        }
        default:
          break; // pong, and messages this version does not know
      }
    }
  }

  private event(msg: FeedMessage): FeedMessage | undefined {
    const seq = msg.seq;
    if (typeof seq === "number") {
      if (this.lastSeq !== undefined && seq <= this.lastSeq) return undefined;
      this.lastSeq = seq;
    }
    const payload = msg.payload;
    if (payload === null || typeof payload !== "object") return msg;
    const row = payload as Record<string, unknown>;
    const venue = str(msg.venue) ?? str(row.venue) ?? "";
    switch (msg.kind) {
      case "trade": {
        const key = identity(venue, row);
        if (key === undefined) return msg;
        if (this.seen.has(key)) return undefined;
        this.remember(key);
        return msg;
      }
      case "trades_batch": {
        const fills = row.fills;
        if (!Array.isArray(fills)) return msg;
        const fresh = fills.filter((f) => {
          const key = f !== null && typeof f === "object" ? identity(venue, f as Record<string, unknown>) : undefined;
          if (key === undefined) return true;
          if (this.seen.has(key)) return false;
          this.remember(key);
          return true;
        });
        if (fresh.length === 0) return undefined;
        if (fresh.length === fills.length) return msg;
        return { ...msg, payload: { ...row, fills: fresh, count: fresh.length } };
      }
      case "trade_withdrawn": {
        const key = identity(venue, row);
        if (key !== undefined) this.seen.delete(key);
        return msg;
      }
      default:
        return msg;
    }
  }

  private remember(key: string): void {
    this.seen.set(key, true);
    if (this.seen.size > DEDUPE_TRADES) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
  }
}

function parse(text: string): FeedMessage | undefined {
  try {
    const v = JSON.parse(text) as unknown;
    if (v !== null && typeof v === "object" && typeof (v as { op?: unknown }).op === "string") return v as FeedMessage;
  } catch {
    // unreadable: the caller says so
  }
  return undefined;
}

function identity(venue: string, row: Record<string, unknown>): string | undefined {
  const tx = row.tx_hash;
  const index = row.log_index;
  if (typeof tx !== "string" || typeof index !== "number") return undefined;
  return `${str(row.venue) ?? venue}|${tx.toLowerCase()}|${index}`;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}
