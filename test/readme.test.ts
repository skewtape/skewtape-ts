/**
 * The README's quickstart runs as written against the mock API. The lines
 * between the markers below are the README's TypeScript block after its
 * construction line, held here so tsc type-checks them and node:test runs
 * them; the first assertion keeps the two copies identical, so a field that
 * does not exist fails make sdk-test. The key format is checked too.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Skewtape } from "../src/index.js";
import { KalshiMock } from "./kalshi_mock.js";
import { golden, MockAPI, params } from "./mock.js";

const HERE = fileURLToPath(import.meta.url);
const README = join(HERE, "..", "..", "README.md");

function readmeBlock(): string[] {
  const text = readFileSync(README, "utf8");
  assert.ok(text.includes("st_live_") && !text.includes("sk_live_"), "Skewtape keys are st_live_; sk_live_ is Stripe's prefix");
  const block = /```ts\n([\s\S]*?)\n```/.exec(text);
  assert.ok(block, "the README has a ts block");
  const lines = block[1]!.split("\n");
  const start = lines.findIndex((l) => l.startsWith("const sk = new Skewtape("));
  assert.ok(start >= 0, "the quickstart constructs sk");
  return trimBlank(lines.slice(start + 1));
}

function testBlock(): string[] {
  const lines = readFileSync(HERE, "utf8").split("\n");
  const start = lines.findIndex((l) => l.trim() === "// README-START");
  const end = lines.findIndex((l) => l.trim() === "// README-END");
  assert.ok(start >= 0 && end > start);
  const body = trimBlank(lines.slice(start + 1, end));
  const indent = Math.min(...body.filter((l) => l.trim() !== "").map((l) => l.length - l.trimStart().length));
  return body.map((l) => l.slice(Math.min(indent, l.length - l.trimStart().length)));
}

function trimBlank(lines: string[]): string[] {
  const out = [...lines];
  while (out.length && out[0]!.trim() === "") out.shift();
  while (out.length && out.at(-1)!.trim() === "") out.pop();
  return out;
}

function kalshiBlock(): string[] {
  const blocks = [...readFileSync(README, "utf8").matchAll(/```ts\n([\s\S]*?)\n```/g)].map((m) => m[1]!).filter((b) => b.includes("sk.kalshi("));
  assert.equal(blocks.length, 1, "the README has one Kalshi block");
  return trimBlank(blocks[0]!.split("\n"));
}

function heldLines(start: string, end: string): string[] {
  const lines = readFileSync(HERE, "utf8").split("\n");
  const a = lines.findIndex((l) => l.trim() === start);
  const b = lines.findIndex((l) => l.trim() === end);
  assert.ok(a >= 0 && b > a);
  const body = trimBlank(lines.slice(a + 1, b));
  const indent = Math.min(...body.filter((l) => l.trim() !== "").map((l) => l.length - l.trimStart().length));
  return body.map((l) => l.slice(Math.min(indent, l.length - l.trimStart().length)));
}

test("the README Kalshi block is the block below, and it runs against the mocks", async () => {
  assert.deepEqual(heldLines("// KALSHI-START", "// KALSHI-END"), kalshiBlock(), "the README's Kalshi block and this test hold the same lines");
  const api = new MockAPI();
  const kalshiApi = new KalshiMock();
  const sk = new Skewtape({ apiKey: "st_test_key", fetch: api.fetch });
  const since = new Date("2026-11-02T00:00:00Z");
  const savedFetch = globalThis.fetch;
  const savedLog = console.log;
  globalThis.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    return new URL(url).hostname === "external-api.kalshi.com" ? kalshiApi.fetch(input, init) : api.fetch(input, init);
  };
  console.log = () => undefined;
  let sticksSeen = 0;
  try {
    // KALSHI-START
    const kalshi = sk.kalshi(); // public requests; with your own key: sk.kalshi({ accessKey: keyId, privateKey: pem })

    // One open market, then its book, its trades and its candlesticks.
    const market = await kalshi.markets({ status: "open", limit: 1 }).first();
    if (market === undefined) throw new Error("no open Kalshi market");
    console.log(market.ticker, market.status, market.yes_bid_dollars, market.yes_ask_dollars);

    const book = await kalshi.orderbook(market.ticker, { depth: 5 });
    console.log(book.best_yes_bid, book.best_no_bid);

    for await (const trade of kalshi.trades({ ticker: market.ticker, since })) {
      console.log(trade.created_time, trade.taker_outcome_side, trade.yes_price_dollars, trade.count_fp);
    }

    const sticks = await kalshi.candlesticks(market.ticker, { period: "1h", since });
    // KALSHI-END
    sticksSeen = sticks.length;
  } finally {
    globalThis.fetch = savedFetch;
    console.log = savedLog;
  }
  const ticker = golden<{ markets: Array<{ ticker: string }> }>("kalshi/markets_page1").markets[0]!.ticker;
  const paths = kalshiApi.requests.map((r) => new URL(r.url).pathname);
  assert.deepEqual(kalshiApi.hosts(), new Set(["external-api.kalshi.com"]));
  const listed = kalshiApi.requests.filter((r) => new URL(r.url).pathname === "/trade-api/v2/markets");
  assert.equal(listed.length, 1, "one /markets request for the one market");
  assert.equal(new URL(listed[0]!.url).searchParams.get("status"), "open");
  assert.ok(paths.includes(`/trade-api/v2/markets/${ticker}/orderbook`));
  assert.ok(paths.includes("/trade-api/v2/markets/trades"));
  assert.ok(paths.includes(`/trade-api/v2/series/${ticker.split("-", 1)[0]}/markets/${ticker}/candlesticks`));
  assert.ok(sticksSeen > 0);
  assert.ok(kalshiApi.requests.every((r) => r.headers.get("x-api-key") === null));
});

function backtestBlock(): string[] {
  const blocks = [...readFileSync(README, "utf8").matchAll(/```ts\n([\s\S]*?)\n```/g)].map((m) => m[1]!).filter((b) => b.includes("sk.backtest("));
  assert.equal(blocks.length, 1, "the README has one backtest block");
  return trimBlank(blocks[0]!.split("\n"));
}

// The Limitless fee row (internal/fees/fees.yaml): one * row for every market.
const LIMITLESS_ROW = {
  category: "*",
  effective_from: "2026-10-12T00:00:00Z",
  effective_to: null,
  formula: "quadratic",
  maker_rebate_params: {},
  min_fee_micros: null,
  rounding: "nearest",
  schema_version: "1.0.0",
  source_url: "https://docs.limitless.exchange/developers/migrate-to-new-trading-venues",
  taker_params: { rate_micros: 50000, round_step_micros: 10 },
  venue: "limitless",
};

test("the README backtest is the block below, and it runs against the mock", async () => {
  assert.deepEqual(heldLines("// BACKTEST-START", "// BACKTEST-END"), backtestBlock(), "the README's backtest block and this test hold the same lines");
  const api = new MockAPI();
  api.pages["/v1/fees"] = [{ data: [LIMITLESS_ROW], next_cursor: null }];
  const sk = new Skewtape({ apiKey: "st_test_key", fetch: api.fetch });
  const printed: unknown[][] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => {
    printed.push(args);
  };
  try {
    // BACKTEST-START
    // Two trades on the first market of the docs' sample event, which resolved on 3 Nov 2026. The event,
    // its markets and the prices are made up for the docs: use a market and prices of your own.
    const sample = await sk.events.get("st_evt_00412");
    const member = sample.members[0]!;
    const yes = (await sk.markets.get(member.venue, member.market_id)).outcomes[0]!.token_id;
    const result = await sk.backtest(
      [
        { venue: member.venue, market_id: member.market_id, token_id: yes, side: "buy", ts: "2026-11-02T10:00:00Z", size: "100", price: "0.40" },
        { venue: member.venue, market_id: member.market_id, token_id: yes, side: "sell", ts: "2026-11-02T20:00:00Z", size: "30", price: "0.62" },
      ],
      { asOf: "2026-11-04T00:00:00Z" },
    );
    console.log(result.totals.pnl_raw, result.totals.pnl_before_fees_raw, result.totals.fees_raw, result.totals.decimals);
    for (const position of result.positions) console.log(position.token_id, position.status, position.outcome, position.pnl_raw);
    // BACKTEST-END
  } finally {
    console.log = log;
  }
  // Limitless's * row at 6 decimals: fees 0.05 x 100 x 0.40 x 0.60 = 1.2 and 0.05 x 30 x 0.62 x 0.38
  // = 0.3534; 70 shares worth 1 each after the Yes resolution.
  const yes = golden<{ data: Array<{ outcomes: Array<{ token_id: string }> }> }>("markets").data[0]!.outcomes[0]!.token_id;
  assert.deepEqual(printed[0], [47_046_600n, 48_600_000n, 1_553_400n, 6]);
  assert.deepEqual(printed[1], [yes, "resolved", "Yes", 47_046_600n]);
  assert.equal(api.to("/v1/fills").length + api.to("/v1/candles").length, 0, "priced trades on a resolved market read no history: the example runs on Free and History");
});

test("the README quickstart is the block below, and it runs against the mock", async () => {
  assert.deepEqual(testBlock(), readmeBlock(), "the README's quickstart and this test hold the same lines");
  const api = new MockAPI();
  // Forty markets on the API: the quickstart asks for five, in one call
  // against a Free plan's monthly calls.
  const markets = golden<{ data: Array<Record<string, unknown>> }>("markets").data;
  api.paged["/v1/markets"] = Array.from({ length: 40 }, (_, i) => ({ ...markets[i % markets.length]!, market_id: `KXMANY-${String(i).padStart(4, "0")}` }));
  const sk = new Skewtape({ apiKey: "st_test_key", fetch: api.fetch });
  const printed: unknown[][] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => {
    printed.push(args);
  };
  try {
    // README-START
    for (const venue of await sk.venues()) console.log(venue.key, venue.flags);

    // Matched events: the same question across venues, with a confidence and
    // whether every member resolves the same way.
    for await (const event of sk.events({ minConfidence: 0.9, resolutionEqual: true })) {
      console.log(event.event_id, event.question_canonical, event.members.map((m) => m.venue));
    }

    const event = await sk.events.get("st_evt_00412");

    // Five markets of one venue, in one call. limit is the most items a list
    // returns; without it a list is every item, read a page a call, each
    // against your plan's monthly calls.
    for await (const market of sk.markets({ venue: "polymarket", limit: 5 })) {
      console.log(market.market_id, market.status, market.fee_category);
    }

    // Fills of a matched event over a dated window (maker legs by default).
    // Fills are on the Builder and Pro plans: a Free or History key gets a
    // ForbiddenPlanError here.
    const since = new Date("2026-11-02T00:00:00Z");
    const until = new Date("2026-11-03T00:00:00Z");
    for await (const fill of sk.fills({ eventId: "st_evt_00412", since, until })) {
      console.log(fill.venue, fill.ts, fill.price);
    }

    // Pairs: matched events with exactly two active members.
    const pairs = await sk.pairs({ minConfidence: 0.9 }).toArray();
    // README-END
    assert.equal(event.event_id, "st_evt_00412");
    assert.ok(pairs.length >= 0);
  } finally {
    console.log = log;
  }
  const paths = api.requests.map((r) => new URL(r.url).pathname);
  for (const path of ["/v1/venues", "/v1/matched_events", "/v1/matched_events/st_evt_00412", "/v1/markets", "/v1/fills"]) {
    assert.ok(paths.includes(path), `the quickstart calls ${path}`);
  }
  assert.deepEqual(api.to("/v1/markets").map((r) => params(r).get("limit")), ["5"], "one call for the five markets, not every page");
  assert.ok(printed.some((args) => args[0] === "KXMANY-0004") && !printed.some((args) => args[0] === "KXMANY-0005"), "five markets printed");
  const fills = api.to("/v1/fills")[0]!;
  assert.ok(params(fills).get("from")!.startsWith("2026-11-02T00:00:00"), "the fills window is the docs' dated one");
  assert.ok(params(fills).get("to")!.startsWith("2026-11-03T00:00:00"));
  const price = golden<{ data: Array<{ price: number }> }>("fills").data[0]!.price;
  assert.ok(printed.some((args) => args.includes(price)), "the fill line prints a field that exists");
});
