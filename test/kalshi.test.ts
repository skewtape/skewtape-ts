/**
 * sk.kalshi(), the optional live Kalshi client, on hand-built fixtures in
 * the shape of Kalshi's API (sdk/testdata-kalshi, scripts/sdk-kalshi-fixtures.py): every route, the paging, the 429 backoff, both error
 * shapes, the signing, the join helpers, and the two guarantees E8-T3 asks
 * for: no request to any Skewtape host, and nothing written to disk.
 */

import assert from "node:assert/strict";
import { constants, generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import fs from "node:fs";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  ConfigurationError,
  DEFAULT_BASE_URL,
  DEFAULT_KALSHI_BASE_URL,
  Kalshi,
  KalshiError,
  Skewtape,
  SkewtapeError,
  VERSION,
  seriesTickerOf,
  type MatchedEvent,
} from "../src/index.js";
import { candlestickFromRaw, kalshiError, orderbookFromRaw } from "../src/kalshi.js";
import { KALSHI_PREFIX, KalshiMock } from "./kalshi_mock.js";
import { golden, params } from "./mock.js";

const NOW_MS = 1794427260_000; // 2026-11-11T20:01:00Z, just after the fixtures' candle window
const TICKER = "KXSAMPLE-26NOV05-A";
const MARKET = "KXSAMPLE-26NOV05-A";

type Market = { ticker: string };
type Markets = { cursor: string; markets: Market[] };
type Trades = { cursor: string; trades: Array<{ trade_id: string }> };

function client(api: KalshiMock, sleeps: number[] = [], options: ConstructorParameters<typeof Kalshi>[0] = {}): Kalshi {
  return new Kalshi({
    fetch: api.fetch,
    sleep: async (s) => {
      sleeps.push(s);
    },
    now: () => NOW_MS,
    ...options,
  });
}

// Belt and braces: the client reads no environment variable, and the test
// "the key configuration" proves it; this keeps a machine that has tape's
// KALSHI_* variables set from touching any other test.
function withoutKeyEnv<T>(run: () => T): T {
  const saved = [process.env.KALSHI_ACCESS_KEY, process.env.KALSHI_PRIVATE_KEY_PEM];
  delete process.env.KALSHI_ACCESS_KEY;
  delete process.env.KALSHI_PRIVATE_KEY_PEM;
  try {
    return run();
  } finally {
    if (saved[0] !== undefined) process.env.KALSHI_ACCESS_KEY = saved[0];
    if (saved[1] !== undefined) process.env.KALSHI_PRIVATE_KEY_PEM = saved[1];
  }
}

/** Every route the client has, once. */
async function everyCall(k: Kalshi): Promise<void> {
  await k.markets({ status: "open" }).toArray();
  await k.market(MARKET);
  await k.trades({ ticker: TICKER, since: new Date("2026-11-11T18:00:00Z") }).toArray();
  await k.orderbook(TICKER, { depth: 10 });
  await k.candlesticks(TICKER, { period: "1m", since: 1794420000, until: 1794427200 });
  await k.marketsFor(golden<MatchedEvent>("matched_event"));
}

test("kalshi markets: paging through the cursor, the row, one market, the pages", async () => {
  const api = new KalshiMock();
  const k = client(api);
  const markets = await k.markets({ status: "open", pageSize: 3 }).toArray();
  const want = [...golden<Markets>("kalshi/markets_page1").markets, ...golden<Markets>("kalshi/markets_page2").markets].map((m) => m.ticker);
  assert.deepEqual(markets.map((m) => m.ticker), want);
  const [first, second] = api.requests;
  assert.equal(new URL(first!.url).pathname, `${KALSHI_PREFIX}/markets`);
  assert.deepEqual(Object.fromEntries(params(first!)), { limit: "3", status: "open", mve_filter: "exclude" });
  assert.equal(params(second!).get("cursor"), golden<Markets>("kalshi/markets_page1").cursor);
  const m = markets[0]!;
  assert.equal(m.event_ticker, "KXSAMPLE-26NOV05");
  assert.equal(m.series_ticker, "KXSAMPLE");
  assert.equal(m.market_type, "binary");
  assert.equal(m.status, "active");
  assert.equal(m.result, "");
  assert.equal(m.open_time?.toISOString(), "2026-11-01T09:01:00.000Z");
  assert.equal(m.close_time?.toISOString(), "2026-11-20T17:00:00.000Z");
  assert.equal(m.title, "Sample outcome A");
  assert.equal(m.yes_sub_title, "Outcome A");
  assert.equal(m.no_sub_title, "Not outcome A");
  assert.equal(m.yes_ask_dollars, m.raw.yes_ask_dollars);
  assert.equal(m.volume_fp, m.raw.volume_fp);
  assert.ok((m.raw.rules_primary as string).startsWith("If "));
  const one = await k.market(m.ticker);
  assert.deepEqual(one, m);
  assert.equal(new URL(api.requests.at(-1)!.url).pathname, `${KALSHI_PREFIX}/markets/${m.ticker}`);
  const pages: Array<string | null> = [];
  for await (const page of k.markets().pages()) pages.push(page.nextCursor);
  assert.deepEqual(pages, [golden<Markets>("kalshi/markets_page1").cursor, null]);
});

test("kalshi markets: the filters and the multivariate switch", async () => {
  const api = new KalshiMock();
  const k = client(api);
  await k.markets({ seriesTicker: "KXSAMPLE", eventTicker: "KXSAMPLE-26NOV05", multivariate: null }).first();
  let q = params(api.requests.at(-1)!);
  assert.equal(q.get("series_ticker"), "KXSAMPLE");
  assert.equal(q.get("event_ticker"), "KXSAMPLE-26NOV05");
  assert.ok(!q.has("mve_filter") && !q.has("status"));
  await k.markets({ multivariate: true }).first();
  q = params(api.requests.at(-1)!);
  assert.equal(q.get("mve_filter"), "only");
});

test("kalshi trades: the window, the pages and the row", async () => {
  const api = new KalshiMock();
  const k = client(api);
  const trades = await k.trades({ ticker: "KXSAMPLE-26NOV05-A", since: "2026-11-03T10:37:24Z", until: 1793702300, blockTrades: false, pageSize: 5 }).toArray();
  const want = [...golden<Trades>("kalshi/trades_page1").trades, ...golden<Trades>("kalshi/trades_page2").trades].map((t) => t.trade_id);
  assert.deepEqual(trades.map((t) => t.trade_id), want);
  assert.deepEqual(Object.fromEntries(params(api.requests[0]!)), { limit: "5", ticker: "KXSAMPLE-26NOV05-A", min_ts: "1793702244", max_ts: "1793702300", is_block_trade: "false" });
  assert.equal(params(api.requests[1]!).get("cursor"), golden<Trades>("kalshi/trades_page1").cursor);
  const t = trades[0]!;
  assert.equal(t.ticker, "KXSAMPLE-26NOV05-A");
  assert.equal(t.taker_outcome_side, "yes");
  assert.equal(t.taker_book_side, "bid");
  assert.equal(t.yes_price_dollars, "0.4400");
  assert.equal(t.no_price_dollars, "0.5600");
  assert.equal(t.count_fp, "1.00");
  assert.equal(t.created_time?.toISOString(), "2026-11-03T11:37:24.638Z");
  assert.equal(t.is_block_trade, false);
  await k.trades({ since: new Date(1793702244_000) }).toArray();
  const q = params(api.requests.at(-2)!);
  assert.equal(q.get("min_ts"), "1793702244");
  assert.ok(!q.has("ticker") && !q.has("max_ts") && !q.has("is_block_trade"));
});

test("kalshi orderbook: the levels and the best bids", async () => {
  const api = new KalshiMock();
  const k = client(api);
  const book = await k.orderbook(TICKER, { depth: 2 });
  assert.equal(new URL(api.requests.at(-1)!.url).pathname, `${KALSHI_PREFIX}/markets/${TICKER}/orderbook`);
  assert.equal(params(api.requests.at(-1)!).get("depth"), "2");
  const raw = golden<{ orderbook_fp: { yes_dollars: [string, string][]; no_dollars: [string, string][] } }>("kalshi/orderbook").orderbook_fp;
  assert.deepEqual(book.yes.map((l) => [l.price_dollars, l.count_fp]), raw.yes_dollars);
  assert.deepEqual(book.no.map((l) => [l.price_dollars, l.count_fp]), raw.no_dollars);
  assert.deepEqual(book.best_yes_bid, book.yes.at(-1));
  assert.deepEqual(book.best_no_bid, book.no.at(-1));
  assert.equal(book.ticker, TICKER);
  const empty = orderbookFromRaw("T", { orderbook_fp: { yes_dollars: [], no_dollars: [] } });
  assert.equal(empty.best_yes_bid, null);
  assert.equal(empty.best_no_bid, null);
  await k.orderbook(TICKER);
  assert.ok(!params(api.requests.at(-1)!).has("depth"));
});

test("kalshi candlesticks: the series, the period and the window", async () => {
  const api = new KalshiMock();
  const k = client(api);
  const sticks = await k.candlesticks(TICKER, { period: "1m", since: new Date("2026-11-11T18:00:00Z"), until: 1794427200 });
  const req = api.requests.at(-1)!;
  assert.equal(new URL(req.url).pathname, `${KALSHI_PREFIX}/series/KXSAMPLE/markets/${TICKER}/candlesticks`);
  assert.deepEqual(Object.fromEntries(params(req)), { start_ts: "1794420000", end_ts: "1794427200", period_interval: "1" });
  const want = golden<{ candlesticks: Array<{ end_period_ts: number; price: Record<string, string>; yes_bid: Record<string, string>; yes_ask: Record<string, string>; volume_fp: string; open_interest_fp: string }> }>("kalshi/candlesticks").candlesticks;
  assert.deepEqual(sticks.map((s) => s.end_period!.getTime() / 1000), want.map((s) => s.end_period_ts));
  assert.ok(sticks.every((s) => s.period_minutes === 1));
  assert.equal(sticks[0]!.start_period!.getTime(), sticks[0]!.end_period!.getTime() - 60_000);
  const quiet = sticks.filter((s) => s.price.open_dollars === null);
  const traded = sticks.filter((s) => s.price.open_dollars !== null);
  assert.ok(quiet.length > 0 && traded.length > 0);
  assert.equal(traded[0]!.price.close_dollars, (traded[0]!.raw.price as Record<string, string>).close_dollars);
  assert.equal(quiet[0]!.yes_bid.close_dollars, (quiet[0]!.raw.yes_bid as Record<string, string>).close_dollars);
  assert.equal(sticks.at(-1)!.yes_ask.open_dollars, want.at(-1)!.yes_ask.open_dollars);
  assert.equal(sticks.at(-1)!.volume_fp, want.at(-1)!.volume_fp);
  assert.equal(sticks.at(-1)!.open_interest_fp, want.at(-1)!.open_interest_fp);
  await k.candlesticks(TICKER, { since: 1794420000 });
  const q = params(api.requests.at(-1)!);
  assert.equal(q.get("period_interval"), "60");
  assert.equal(q.get("end_ts"), String(NOW_MS / 1000));
  await assert.rejects(k.candlesticks(TICKER, { period: 1440, since: 1794420000, seriesTicker: "OTHER" }), KalshiError);
  assert.ok(new URL(api.requests.at(-1)!.url).pathname.startsWith(`${KALSHI_PREFIX}/series/OTHER/`));
  await assert.rejects(k.candlesticks(TICKER, { period: "5m" as "1m", since: 1794420000 }), ConfigurationError);
  assert.equal(seriesTickerOf("KXSAMPLETEMP-26NOV06-T50"), "KXSAMPLETEMP");
});

test("kalshi join helpers use the ticker kalshi members carry", async () => {
  const api = new KalshiMock();
  const k = client(api);
  const event = golden<MatchedEvent>("matched_event");
  // The sample event's first member (a Limitless market) made Kalshi's.
  const member = { ...event.members[0]!, venue: "kalshi" };
  const page1 = golden<Markets>("kalshi/markets_page1").markets;
  event.members[0] = { ...member, market_id: page1[0]!.ticker };
  event.members.push({ ...member, market_id: page1[1]!.ticker });
  event.members.push({ ...member, venue: "kalshi_dflow", market_id: "RETIRED-VENUE-TICKER" }); // retired 20 Nov 2026: not a Kalshi ticker
  event.members.push({ ...member, venue: "kalshi", market_id: page1[2]!.ticker, status: "inactive" });
  assert.deepEqual(k.tickers(event), [page1[0]!.ticker, page1[1]!.ticker]);
  assert.deepEqual(k.tickers(event, { includeInactive: true }), page1.map((m) => m.ticker));
  const markets = await k.marketsFor(event);
  assert.deepEqual(markets.map((m) => m.ticker), [page1[0]!.ticker, page1[1]!.ticker]);
  assert.equal(api.requests.length, 1);
  assert.equal(params(api.requests[0]!).get("tickers"), `${page1[0]!.ticker},${page1[1]!.ticker}`);
  assert.deepEqual(await k.marketsFor({ members: [{ venue: "polymarket", market_id: "0x1", status: "active" }] }), []);
  assert.equal(api.requests.length, 1);
});

test("kalshi: no request reaches a Skewtape host and the API key never leaves", async () => {
  const api = new KalshiMock();
  const sk = new Skewtape({ apiKey: "st_test_key_never_sent_to_kalshi", fetch: api.fetch });
  const k = withoutKeyEnv(() => sk.kalshi({ fetch: api.fetch, now: () => NOW_MS }));
  assert.equal(k.authenticated, false);
  await everyCall(k);
  assert.ok(api.requests.length >= 7);
  assert.deepEqual(api.hosts(), new Set(["external-api.kalshi.com"]));
  for (const r of api.requests) {
    const url = new URL(r.url);
    assert.ok(!url.hostname.endsWith("skewtape.com"), url.hostname);
    assert.ok(!url.href.startsWith(DEFAULT_BASE_URL));
    assert.equal(r.headers.get("x-api-key"), null);
    assert.ok(!JSON.stringify([...r.headers.entries()]).includes("st_test_key_never_sent_to_kalshi"));
    assert.equal(r.headers.get("user-agent"), `skewtape-ts/${VERSION}`);
    assert.equal(r.headers.get("accept"), "application/json");
    assert.equal(r.method, "GET");
  }
  assert.equal(withoutKeyEnv(() => new Kalshi({ fetch: api.fetch })).baseUrl, DEFAULT_KALSHI_BASE_URL);
});

test("kalshi: nothing is written to disk", async () => {
  // The module touches no file API at all...
  const source = readFileSync(new URL("../src/kalshi.ts", import.meta.url), "utf8");
  for (const mod of ['"node:fs', '"fs"', '"fs/', '"node:os"', '"node:child_process"', '"node:worker_threads"', '"node:stream']) {
    assert.ok(!source.includes(mod), `src/kalshi.ts imports ${mod}`);
  }
  // ...and every call runs with the file-writing functions refused, in an
  // empty working directory that must stay empty.
  const names = ["writeFileSync", "writeFile", "appendFileSync", "appendFile", "openSync", "open", "mkdirSync", "mkdir", "mkdtempSync", "mkdtemp", "renameSync", "rename", "copyFileSync", "copyFile", "createWriteStream", "rmSync", "rm", "unlinkSync", "unlink", "truncateSync", "truncate"] as const;
  const fsAny = fs as unknown as Record<string, unknown>;
  const promisesAny = fs.promises as unknown as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  const savedPromises = new Map<string, unknown>();
  const dir = mkdtempSync(join(tmpdir(), "skewtape-kalshi-"));
  const cwd = process.cwd();
  const api = new KalshiMock();
  try {
    process.chdir(dir);
    for (const name of names) {
      saved.set(name, fsAny[name]);
      fsAny[name] = () => {
        throw new Error(`the Kalshi client wrote to disk through fs.${name}`);
      };
      if (name in promisesAny) {
        savedPromises.set(name, promisesAny[name]);
        promisesAny[name] = () => {
          throw new Error(`the Kalshi client wrote to disk through fs.promises.${name}`);
        };
      }
    }
    const k = withoutKeyEnv(() => client(api));
    await everyCall(k);
    api.rateLimitNext = 1;
    await k.market(MARKET);
    await assert.rejects(k.market("KXNOTHING-1"), KalshiError);
  } finally {
    for (const [name, fn] of saved) fsAny[name] = fn;
    for (const [name, fn] of savedPromises) promisesAny[name] = fn;
    process.chdir(cwd);
  }
  assert.deepEqual(readdirSync(dir), []);
  rmSync(dir, { recursive: true });
});

test("kalshi: a 429 backs off, then raises", async () => {
  const api = new KalshiMock();
  const sleeps: number[] = [];
  const k = withoutKeyEnv(() => client(api, sleeps));
  api.rateLimitNext = 2;
  await k.orderbook(TICKER);
  assert.deepEqual(sleeps, [0.5, 1]);
  assert.equal(api.requests.length, 3);
  api.rateLimitNext = 4;
  sleeps.length = 0;
  const err = await k.orderbook(TICKER).then(
    () => assert.fail("no error"),
    (e: unknown) => e as KalshiError,
  );
  assert.deepEqual(sleeps, [0.5, 1, 2]);
  assert.ok(err instanceof KalshiError && err instanceof SkewtapeError);
  assert.equal(err.status, 429);
  assert.equal(err.code, "too_many_requests");
  assert.equal(err.message, "too many requests");
  assert.equal(err.retryAfter, undefined);
  assert.equal(err.details, undefined);
  api.rateLimitNext = 1;
  api.retryAfter = "3";
  sleeps.length = 0;
  await k.orderbook(TICKER);
  assert.deepEqual(sleeps, [3]);
  api.rateLimitNext = 1;
  await assert.rejects(withoutKeyEnv(() => client(api, [], { maxRetries: 0 })).orderbook("X"), KalshiError);
  assert.throws(() => withoutKeyEnv(() => client(api, [], { maxRetries: -1 })), ConfigurationError);
});

test("kalshi: both error shapes", async () => {
  const api = new KalshiMock();
  const k = withoutKeyEnv(() => client(api));
  const flat = await k.market("KXNOTHING-1").then(
    () => assert.fail("no error"),
    (e: unknown) => e as KalshiError,
  );
  assert.equal(flat.status, 404);
  assert.equal(flat.code, "not_found");
  assert.equal(flat.message, "market not found");
  const nested = kalshiError(401, new Headers(), JSON.stringify({ error: { code: "authentication_error", message: "We could not authenticate your request", details: "INCORRECT_API_KEY_SIGNATURE" } }));
  assert.equal(nested.code, "authentication_error");
  assert.equal(nested.details, "INCORRECT_API_KEY_SIGNATURE");
  assert.equal(nested.status, 401);
  assert.equal(nested.toString(), "We could not authenticate your request [authentication_error]");
  const blank = kalshiError(502, new Headers({ "Retry-After": "1" }), "<html>bad gateway</html>");
  assert.equal(blank.message, "Kalshi HTTP 502");
  assert.equal(blank.code, undefined);
  assert.equal(blank.retryAfter, 1);
  const notJson = withoutKeyEnv(() => new Kalshi({ fetch: async () => new Response("not json", { status: 200 }) }));
  await assert.rejects(notJson.market("X"), KalshiError);
  const noMarket = withoutKeyEnv(() => new Kalshi({ fetch: async () => new Response(JSON.stringify({ markets: [] }), { status: 200 }) }));
  await assert.rejects(noMarket.market("X"), KalshiError);
});

test("kalshi: a redirect is not followed, as Python's client follows none", async () => {
  const seen: RequestInit[] = [];
  const moved = withoutKeyEnv(
    () =>
      new Kalshi({
        fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
          seen.push(init ?? {});
          return new Response("<html>moved</html>", { status: 302, headers: { Location: "https://blocked.example/" } });
        },
      }),
  );
  const err = await moved.orderbook("KXNOTHING-1").then(
    () => assert.fail("no error"),
    (e: unknown) => e as KalshiError,
  );
  assert.ok(err instanceof KalshiError);
  assert.equal(err.status, 302);
  assert.equal(err.message, "Kalshi HTTP 302");
  assert.equal(seen[0]?.redirect, "manual");
  const opaque = withoutKeyEnv(
    () => new Kalshi({ fetch: async () => Object.defineProperty(new Response(null, { status: 200 }), "type", { value: "opaqueredirect" }) }),
  );
  await assert.rejects(opaque.orderbook("KXNOTHING-1"), /Kalshi answered with a redirect, which this client does not follow/);
});

function checkSigned(request: Request, publicKey: KeyObject, accessKey: string, path: string): void {
  assert.equal(request.headers.get("kalshi-access-key"), accessKey);
  const ts = request.headers.get("kalshi-access-timestamp");
  assert.equal(ts, String(NOW_MS));
  const message = Buffer.from(`${ts}GET${path}`);
  const signature = Buffer.from(request.headers.get("kalshi-access-signature")!, "base64");
  if (publicKey.asymmetricKeyType === "ed25519") assert.ok(verify(null, message, publicKey, signature), "Ed25519 signature verifies");
  else assert.ok(verify("sha256", message, { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }, signature), "RSA-PSS signature verifies");
}

test("kalshi: signing with Ed25519 and RSA keys", async () => {
  const api = new KalshiMock();
  for (const pair of [generateKeyPairSync("ed25519"), generateKeyPairSync("rsa", { modulusLength: 2048 })]) {
    const pem = pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    api.requests.length = 0;
    const k = client(api, [], { accessKey: "key-id-1", privateKey: pem });
    assert.equal(k.authenticated, true);
    await k.orderbook(TICKER, { depth: 5 });
    const req = api.requests.at(-1)!;
    assert.ok(req.url.includes("depth=5"));
    // The signed path is the request path without the query string.
    checkSigned(req, pair.publicKey, "key-id-1", `${KALSHI_PREFIX}/markets/${TICKER}/orderbook`);
    await k.markets({ status: "open" }).toArray();
    checkSigned(api.requests.at(-1)!, pair.publicKey, "key-id-1", `${KALSHI_PREFIX}/markets`);
  }
  api.requests.length = 0;
  await withoutKeyEnv(() => client(api)).orderbook(TICKER);
  assert.ok(![...api.requests.at(-1)!.headers.keys()].some((h) => h.startsWith("kalshi-access")));
});

test("kalshi: the key configuration", async () => {
  const api = new KalshiMock();
  const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  withoutKeyEnv(() => {
    assert.throws(() => client(api, [], { accessKey: "key-id-1" }), /together/);
    assert.throws(() => client(api, [], { privateKey: pem }), /together/);
    assert.throws(() => client(api, [], { accessKey: "key-id-1", privateKey: "-----BEGIN PRIVATE KEY-----\nnope\n-----END PRIVATE KEY-----\n" }), /not a PEM private key/);
  });
  // The key comes from the options only: tape's own variable names, set in
  // the environment, change nothing (the client stays public, nothing is signed).
  const saved = [process.env.KALSHI_ACCESS_KEY, process.env.KALSHI_PRIVATE_KEY_PEM];
  process.env.KALSHI_ACCESS_KEY = "key-from-env";
  process.env.KALSHI_PRIVATE_KEY_PEM = pem;
  try {
    const k = client(api);
    assert.equal(k.authenticated, false);
    await k.orderbook("X");
  } finally {
    if (saved[0] === undefined) delete process.env.KALSHI_ACCESS_KEY;
    else process.env.KALSHI_ACCESS_KEY = saved[0];
    if (saved[1] === undefined) delete process.env.KALSHI_PRIVATE_KEY_PEM;
    else process.env.KALSHI_PRIVATE_KEY_PEM = saved[1];
  }
  assert.ok(![...api.requests.at(-1)!.headers.keys()].some((h) => h.startsWith("kalshi-access")));
});

test("kalshi: an orderbook in an unknown shape is refused, empty sides are empty", async () => {
  assert.throws(() => orderbookFromRaw("T", { orderbook: { yes: [[42, 10]], no: [] } }), (err: unknown) => err instanceof KalshiError && /orderbook_fp/.test(err.message));
  assert.throws(() => orderbookFromRaw("T", { orderbook_fp: null }), KalshiError);
  const k = new Kalshi({ fetch: async () => new Response(JSON.stringify({ book: {} }), { status: 200 }) });
  await assert.rejects(k.orderbook("T"), KalshiError);
  const empty = orderbookFromRaw("T", { orderbook_fp: { yes_dollars: null, no_dollars: [] } });
  assert.deepEqual(empty.yes, []);
  assert.deepEqual(empty.no, []);
  assert.equal(empty.best_yes_bid, null);
});

test("kalshi: a candlestick with no end has no period", () => {
  const stick = candlestickFromRaw({ price: {}, yes_bid: {}, yes_ask: {}, volume_fp: "0.00", open_interest_fp: "1.00" }, 60);
  assert.equal(stick.end_period, null);
  assert.equal(stick.start_period, null);
});

test("kalshi: a request past the timeout is a KalshiError", async () => {
  const hanging: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  const k = new Kalshi({ fetch: hanging, timeout: 0.01 });
  assert.equal(k.timeout, 0.01);
  // AbortSignal.timeout's timer does not keep the event loop alive on its own.
  const keepAlive = setTimeout(() => undefined, 5_000);
  try {
    await assert.rejects(k.orderbook("T"), (err: unknown) => err instanceof KalshiError && /0\.01 s/.test(err.message));
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(new Kalshi({ fetch: hanging }).timeout, 30);
  assert.throws(() => new Kalshi({ timeout: 0 }), ConfigurationError);
});

test("kalshi: the Skewtape client hands out an independent Kalshi client", async () => {
  const api = new KalshiMock();
  const sk = new Skewtape({ apiKey: "st_test_key", fetch: api.fetch });
  const k = withoutKeyEnv(() => sk.kalshi({ fetch: api.fetch, baseUrl: "https://api.elections.kalshi.com/trade-api/v2/" }));
  assert.ok(k instanceof Kalshi);
  assert.equal(k.baseUrl, "https://api.elections.kalshi.com/trade-api/v2");
  await k.orderbook("X");
  const url = new URL(api.requests.at(-1)!.url);
  assert.equal(url.hostname, "api.elections.kalshi.com");
  assert.equal(url.pathname, `${KALSHI_PREFIX}/markets/X/orderbook`);
});

test("kalshi: a timeout while the body is read is the KalshiError that names the seconds", async () => {
  // A reply whose body never ends: the stream errors only when the request is aborted.
  const endless =
    (status: number): typeof fetch =>
    async (_input, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            init?.signal?.addEventListener("abort", () => controller.error(init.signal?.reason));
          },
        }),
        { status },
      );
  const keepAlive = setTimeout(() => undefined, 5_000);
  try {
    for (const status of [200, 500]) {
      const k = new Kalshi({ fetch: endless(status), timeout: 0.01 });
      await assert.rejects(k.orderbook("T"), (err: unknown) => {
        assert.ok(err instanceof KalshiError, String(err));
        assert.match(err.message, /0\.01 s/);
        return true;
      });
    }
  } finally {
    clearTimeout(keepAlive);
  }
});
