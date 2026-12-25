/**
 * sk.quote: the conformance vectors tape writes (conformance/quote.json), and
 * the call itself over the quote context golden and hand-built books. No venue
 * is called: the venue fetch is a mock.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BookUnavailable,
  InvalidQuoteInputError,
  QuoteError,
  RuleMismatchError,
  Skewtape,
  SkewtapeError,
  VenueUnreachableError,
  computeQuote,
  type Book,
  type BookRequest,
  type QuoteInput,
} from "../src/index.js";
import { micros } from "../src/quote.js";
import { golden, MockAPI } from "./mock.js";

// conformance/ beside the package in the SDK repository (the release copies it
// there), the repository's own conformance/ when the package is staged in tape.
const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONFORMANCE =
  [join(PACKAGE, "conformance", "quote.json"), join(PACKAGE, "..", "..", "conformance", "quote.json")].find((p) => existsSync(p)) ??
  join(PACKAGE, "conformance", "quote.json");

interface Vector {
  name: string;
  input: QuoteInput;
  want?: unknown;
  want_error?: string;
}

function vectors(): Vector[] {
  return (JSON.parse(readFileSync(CONFORMANCE, "utf8")) as { vectors: Vector[] }).vectors;
}

const EVENT = "st_evt_00412";
const CONTEXT_PATH = `/v1/quote-context/${EVENT}`;
const PM_YES = "48331043336612883890938759509493159234755048973500640148014422747788308965732";

test("every conformance vector gives its result or its error", () => {
  const vs = vectors();
  assert.ok(vs.length >= 30);
  const codes = new Set<string>();
  for (const v of vs) {
    if (v.want_error) {
      assert.throws(
        () => computeQuote(v.input),
        (err: unknown) => err instanceof QuoteError && err.code === v.want_error,
        v.name,
      );
      codes.add(v.want_error);
    } else {
      assert.deepEqual(JSON.parse(JSON.stringify(computeQuote(v.input))), v.want, v.name);
    }
  }
  assert.deepEqual([...codes].sort(), ["invalid_input", "rule_mismatch", "venue_unreachable"]);
});

test("a changed result fails the vectors", () => {
  const v = vectors().find((x) => x.name === "split_ranks_by_fee") as Vector;
  const want = structuredClone(v.want) as { net_micros: number };
  want.net_micros += 1;
  assert.notDeepEqual(JSON.parse(JSON.stringify(computeQuote(v.input))), want);
});

test("the errors carry the note and the venues", () => {
  const byName = new Map(vectors().map((v) => [v.name, v]));
  assert.throws(
    () => computeQuote((byName.get("rule_mismatch_refused") as Vector).input),
    (err: unknown) => err instanceof RuleMismatchError && err instanceof SkewtapeError && err.detail.includes("Polymarket resolves on the AP call"),
  );
  assert.throws(
    () => computeQuote((byName.get("every_venue_unreachable") as Vector).input),
    (err: unknown) =>
      err instanceof VenueUnreachableError && err.detail === "polymarket (dns: clob.polymarket.com does not resolve from this network); kalshi (connection refused)",
  );
});

/** The venues' hosts, mocked: Polymarket's CLOB serves the books given by token id; every request is recorded. */
// The context golden (sdk/testdata/quote_context.json) holds a Limitless and a
// Polymarket member, and this client reads the books of Polymarket and Kalshi.
// Most tests here quote a Kalshi member beside Polymarket's: the golden with
// its first member made a Kalshi market under the Kalshi client fixtures'
// made-up ticker, and its Polymarket member's fee category withheld, as a
// request the data policy masks it for sees it. The book served under the
// ticker is the Kalshi client's fixture (sdk/testdata-kalshi/orderbook.json),
// whose numbers are invented.
const KALSHI_TICKER = "KXSAMPLE-26NOV05-A";
const KALSHI_FEE = {
  venue: "kalshi",
  category: "quadratic:1",
  effective_from: "2026-07-07T00:00:00Z",
  effective_to: null,
  formula: "quadratic",
  taker_params: { rate_micros: 70000, round_step_micros: 1 },
  maker_rebate_params: {},
  min_fee_micros: null,
  rounding: "up",
  source_url: "https://kalshi.com/docs/kalshi-fee-schedule.pdf",
  schema_version: "1.0.0",
};

/** The context golden with a Kalshi member first and Polymarket's fee masked. */
function kalshiContext<T = Record<string, unknown>>(): T {
  const ctx = golden<{ members: Array<Record<string, unknown>> }>("quote_context");
  ctx.members[0] = {
    venue: "kalshi",
    market_id: KALSHI_TICKER,
    side_yes_label: "Yes",
    side_no_label: "Yes",
    outcome_map: { yes: "yes", no: "no" },
    tokens: [
      { label: "Yes", token_id: "yes" },
      { label: "Yes", token_id: "no" },
    ],
    fee_category: "quadratic:1",
    fee_status: "ok",
    fee: KALSHI_FEE,
    fee_per: "level",
    blocked: false,
    block_reason_code: null,
  };
  Object.assign(ctx.members[1]!, {
    outcome_map: { "1": "yes", "2": "no" },
    fee_category: null,
    fee_status: "masked",
    fee: null,
    blocked: true,
    block_reason_code: "licence_undecided",
  });
  return ctx as T;
}
const KALSHI_BOOK_PATH = `/trade-api/v2/markets/${KALSHI_TICKER}/orderbook`;
const EMPTY_KALSHI_BOOK = { orderbook_fp: { yes_dollars: [], no_dollars: [] } };

/** A JSON reply. */
function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/**
 * The venues' hosts, mocked: Polymarket's CLOB serves the books given by
 * token id, and Kalshi's Trade API the replies given by ticker (an unknown
 * one is two empty sides, as Kalshi answers); every request is recorded.
 */
class Venues {
  readonly requests: Request[] = [];
  books: Record<string, unknown> = {};
  kalshiReplies: Record<string, () => Response> = {};
  /** Polymarket's reply to every /book request, when set. */
  pmReply: (() => Response) | undefined;
  fail: Error | undefined;

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    this.requests.push(request);
    if (this.fail) throw this.fail;
    const url = new URL(request.url);
    if (url.host === "clob.polymarket.com" && url.pathname === "/book") {
      if (this.pmReply) return this.pmReply();
      const book = this.books[url.searchParams.get("token_id") ?? ""];
      if (!book) return json(404, { error: "No orderbook exists for the requested token id" });
      return json(200, book);
    }
    const prefix = "/trade-api/v2/markets/";
    if (url.host === "external-api.kalshi.com" && url.pathname.startsWith(prefix) && url.pathname.endsWith("/orderbook")) {
      const ticker = decodeURIComponent(url.pathname.slice(prefix.length, -"/orderbook".length));
      return this.kalshiReplies[ticker]?.() ?? json(200, EMPTY_KALSHI_BOOK);
    }
    return new Response(null, { status: 404 });
  };

  /** Kalshi's book for the event's member, served as given. */
  kalshiBook(book: unknown): void {
    this.kalshiReplies[KALSHI_TICKER] = () => json(200, book);
  }

  kalshiRequests(): Request[] {
    return this.requests.filter((q) => new URL(q.url).host === "external-api.kalshi.com");
  }
}

function pmBook(asks: Array<[string, string]>, bids: Array<[string, string]> = [], minSize = "5"): unknown {
  // The CLOB's levels: decimal strings in dollars and contracts.
  return {
    market: "0x8b2e5f0c4d7a19e3b6f2c8a0d4e7b1f39c5a2d8e6b0f4c7a1d9e3b5f8c2a6d40",
    asset_id: PM_YES,
    bids: bids.map(([price, size]) => ({ price, size })),
    asks: asks.map(([price, size]) => ({ price, size })),
    min_order_size: minSize,
    tick_size: "0.01",
  };
}

function setup(context: unknown = kalshiContext()): { api: MockAPI; venues: Venues; sk: Skewtape } {
  const api = new MockAPI();
  api.pages[CONTEXT_PATH] = [context as Record<string, unknown>];
  return { api, venues: new Venues(), sk: new Skewtape({ apiKey: "st_test_key", fetch: api.fetch }) };
}

const kalshiBook =
  (asked: BookRequest[] = []) =>
  async (request: BookRequest): Promise<Book> => {
    asked.push(request);
    return { levels: [{ price_micros: 520_000, size_micro: 100_000_000 }] };
  };

test("sk.quote reads the context and both venues' books", async () => {
  const { api, venues, sk } = setup();
  venues.books[PM_YES] = pmBook([
    ["0.55", "40"],
    ["0.52", "100"],
  ]);
  const r = await sk.quote(EVENT, { outcome: "yes", side: "buy", size: 10, venueFetch: venues.fetch });
  assert.equal(r.plan, "venue");
  assert.deepEqual(
    r.legs.map((l) => [l.venue, l.token_id, l.size_micro, l.notional_micros]),
    [["polymarket", PM_YES, 10_000_000, 5_200_000]],
  );
  assert.equal(r.fee_micros, 0);
  // Kalshi's book is read too, and has nothing on the side: no leg there.
  assert.deepEqual(r.skipped, []);
  // Polymarket's fee category is masked under today's policy: unknown, never zero.
  assert.deepEqual(r.warnings, ["fee_unknown: polymarket (masked): its fee is not counted"]);
  assert.equal(r.venues.find((v) => v.venue === "polymarket")?.depth_micro, 140_000_000);
  assert.deepEqual(
    api.requests.map((q) => new URL(q.url).pathname),
    [CONTEXT_PATH],
  );
  // One book read on each venue: Kalshi's by ticker (every level), the
  // CLOB's for the yes token.
  assert.deepEqual(
    venues.requests.map((q) => {
      const u = new URL(q.url);
      return [u.host, u.pathname, u.search];
    }),
    [
      ["external-api.kalshi.com", KALSHI_BOOK_PATH, ""],
      ["clob.polymarket.com", "/book", `?token_id=${PM_YES}`],
    ],
  );
});

test("a sell reads the bids of the no token", async () => {
  const { venues, sk } = setup();
  const ctx = kalshiContext<{ members: Array<{ tokens: Array<{ token_id: string }> }> }>();
  const pmNo = ctx.members[1]?.tokens[1]?.token_id as string;
  venues.books[pmNo] = pmBook(
    [["0.60", "10"]],
    [
      ["0.47", "3"],
      ["0.48", "4"],
    ],
    "1",
  );
  const r = await sk.quote(EVENT, { outcome: "no", side: "sell", size: "5", venueFetch: venues.fetch });
  assert.equal(r.legs[0]?.token_id, pmNo);
  assert.deepEqual([r.filled_micro, r.notional_micros], [5_000_000, 2_390_000]);
});

test("the venue requests carry no Skewtape key and place nothing", async () => {
  const { api, venues, sk } = setup();
  venues.books[PM_YES] = pmBook([["0.52", "100"]]);
  venues.kalshiBook(golden("kalshi/orderbook"));
  await sk.quote(EVENT, { outcome: "yes", side: "buy", size: 10, venueFetch: venues.fetch });
  assert.equal(api.requests[0]?.headers.get("X-API-Key"), "st_test_key");
  assert.deepEqual(new Set(venues.requests.map((q) => new URL(q.url).host)), new Set(["external-api.kalshi.com", "clob.polymarket.com"]));
  for (const q of venues.requests) {
    assert.equal(q.method, "GET");
    assert.equal(q.headers.get("X-API-Key"), null);
    assert.ok(![...q.headers.values()].some((v) => v.includes("st_test_key")));
    // Kalshi's book is public: no Kalshi key either.
    assert.ok(![...q.headers.keys()].some((k) => k.toLowerCase().startsWith("kalshi-access")));
    assert.notEqual(new URL(q.url).host, "api.skewtape.com");
  }
});

/** A quote with Kalshi's book given and Polymarket's left unserved. */
async function kalshiOnly(book: unknown, options: { outcome: string; side: "buy" | "sell"; size: number | string }) {
  const { venues, sk } = setup();
  venues.kalshiBook(book);
  const r = await sk.quote(EVENT, { ...options, venueFetch: venues.fetch });
  return { r, venues };
}

test("Kalshi's book is read from its bids", async () => {
  // The fixture: no bids 8.50 at 0.59 and 20.00 at 0.61; yes bids 15.00 at
  // 0.34 and 64.00 at 0.36.
  const book = golden("kalshi/orderbook");
  // A buy of yes takes the no bids at 1 - p: 20 at 0.39, then 5 at 0.41.
  let { r, venues } = await kalshiOnly(book, { outcome: "yes", side: "buy", size: 25 });
  assert.deepEqual(
    r.skipped.map((s) => [s.venue, s.detail]),
    [["polymarket", "clob.polymarket.com answered HTTP 404"]],
  );
  assert.deepEqual([r.plan, r.filled_micro, r.notional_micros], ["venue", 25_000_000, 9_850_000]);
  // Kalshi's fee per level, 7% quadratic: 0.07 x 0.39 x 0.61 x 20 = 0.33306
  // and 0.07 x 0.41 x 0.59 x 5 = 0.084665.
  assert.equal(r.fee_micros, 333_060 + 84_665);
  assert.equal(r.legs[0]?.token_id, "yes");
  // One GET, to the ticker's orderbook, every level.
  assert.deepEqual(
    venues.kalshiRequests().map((q) => [new URL(q.url).pathname, new URL(q.url).search]),
    [[KALSHI_BOOK_PATH, ""]],
  );
  // A sell of yes takes the yes bids: 30 at 0.36.
  ({ r } = await kalshiOnly(book, { outcome: "yes", side: "sell", size: 30 }));
  assert.deepEqual([r.filled_micro, r.notional_micros], [30_000_000, 10_800_000]);
  // A buy of no takes the yes bids at 1 - p: 10 at 0.64.
  ({ r } = await kalshiOnly(book, { outcome: "no", side: "buy", size: 10 }));
  assert.deepEqual([r.filled_micro, r.notional_micros, r.legs[0]?.token_id], [10_000_000, 6_400_000, "no"]);
  // A sell of no takes the no bids: 9 at 0.61.
  ({ r } = await kalshiOnly(book, { outcome: "no", side: "sell", size: 9 }));
  assert.deepEqual([r.filled_micro, r.notional_micros], [9_000_000, 5_490_000]);
});

test("Kalshi's size step follows its book", async () => {
  // The fixture has fractional counts (8.50): hundredths of a contract.
  let { r } = await kalshiOnly(golden("kalshi/orderbook"), { outcome: "yes", side: "buy", size: "8.25" });
  assert.deepEqual([r.filled_micro, r.notional_micros], [8_250_000, 3_217_500]);
  // A book of whole counts only is taken in whole contracts: 8 of 8.25.
  ({ r } = await kalshiOnly({ orderbook_fp: { yes_dollars: [["0.3600", "64.00"]], no_dollars: [["0.6100", "20.00"]] } }, { outcome: "yes", side: "buy", size: "8.25" }));
  assert.equal(r.filled_micro, 8_000_000);
  // Sub-cent prices are exact: 1 - 0.6125 = 0.3875.
  ({ r } = await kalshiOnly({ orderbook_fp: { yes_dollars: [], no_dollars: [["0.6125", "10.00"]] } }, { outcome: "yes", side: "buy", size: 10 }));
  assert.equal(r.notional_micros, 3_875_000);
  // Past six decimals an ask rounds up and a bid down: 1 - 0.61234567 is
  // 0.38765433, taken at 0.387655; the bid 0.61234567 at 0.612345.
  const odd = { orderbook_fp: { yes_dollars: [], no_dollars: [["0.61234567", "1.00"]] } };
  ({ r } = await kalshiOnly(odd, { outcome: "yes", side: "buy", size: 1 }));
  assert.equal(r.notional_micros, 387_655);
  ({ r } = await kalshiOnly(odd, { outcome: "no", side: "sell", size: 1 }));
  assert.equal(r.notional_micros, 612_345);
});

test("a Kalshi book that cannot be read is unreachable, after one try", async () => {
  const cases: Array<[() => Response, string]> = [
    [() => json(429, { error: { code: "too_many_requests", message: "slow down" } }), `Kalshi's orderbook for ${KALSHI_TICKER}: `],
    [() => json(200, { orderbook: { yes: [[34, 15]] } }), `Kalshi's orderbook for ${KALSHI_TICKER}: `],
    [() => json(200, { orderbook_fp: { yes_dollars: [], no_dollars: [["1.0000", "5.00"]] } }), "Kalshi sent a book this version cannot read (price 1.0000 is outside (0, 1))"],
    [() => json(200, { orderbook_fp: { yes_dollars: [], no_dollars: [["0.5000", "x"]] } }), "Kalshi sent a book this version cannot read"],
    // A row of a shape the Kalshi client drops is not a thinner side.
    [
      () => json(200, { orderbook_fp: { yes_dollars: [], no_dollars: [["0.5900", "8.50"], [59, 8]] } }),
      "Kalshi sent a book this version cannot read (a row of no_dollars is not [price, count])",
    ],
  ];
  for (const [reply, detail] of cases) {
    const { venues, sk } = setup();
    venues.books[PM_YES] = pmBook([["0.52", "100"]]);
    venues.kalshiReplies[KALSHI_TICKER] = reply;
    const r = await sk.quote(EVENT, { outcome: "yes", side: "buy", size: 10, venueFetch: venues.fetch });
    assert.deepEqual(
      r.skipped.map((s) => [s.venue, s.reason]),
      [["kalshi", "venue_unreachable"]],
    );
    const got = r.skipped[0]?.detail ?? "";
    assert.ok(got.startsWith(detail), got);
    assert.equal(venues.kalshiRequests().length, 1, "a 429 is not retried");
  }
});

// kalshi_dflow was retired on 20 Nov 2026: a stored member of it is left out with the reason every venue without a reader gets.
test("a retired venue has no book reader", async () => {
  const ctx = kalshiContext<{ members: Array<Record<string, unknown>> }>();
  (ctx.members[0] as Record<string, unknown>).venue = "kalshi_dflow";
  const { venues, sk } = setup(ctx);
  venues.books[PM_YES] = pmBook([["0.52", "100"]]);
  const r = await sk.quote(EVENT, { outcome: "yes", side: "buy", size: 10, venueFetch: venues.fetch });
  assert.deepEqual(
    r.skipped.map((s) => [s.venue, s.reason]),
    [["kalshi_dflow", "venue_unreachable"]],
  );
  assert.match(r.skipped[0]?.detail ?? "", /no book reader for kalshi_dflow/);
  assert.deepEqual(new Set(venues.requests.map((q) => new URL(q.url).host)), new Set(["clob.polymarket.com"]));
});

test("a masked fee is never compared with a known one", async () => {
  const { venues, sk } = setup();
  venues.books[PM_YES] = pmBook(
    [
      ["0.50", "40"],
      ["0.60", "100"],
    ],
    [],
    "1",
  );
  const asked: BookRequest[] = [];
  const r = await sk.quote(EVENT, { outcome: "yes", side: "buy", size: 100, venueFetch: venues.fetch, bookReaders: { kalshi: kalshiBook(asked) } });
  assert.deepEqual(asked, [{ venue: "kalshi", marketId: KALSHI_TICKER, tokenId: "yes", side: "buy" }]);
  // Polymarket's fee is masked: its 0.50 before fees is never set against
  // Kalshi's 0.52 with its fee (0.07 x 0.52 x 0.48 x 100 = 1.7472). The plan
  // is Kalshi's; Polymarket is quoted alone, before fees.
  assert.equal(r.plan, "venue");
  assert.deepEqual(
    r.legs.map((l) => [l.venue, l.size_micro, l.fee_micros]),
    [["kalshi", 100_000_000, 1_747_200]],
  );
  const pm = r.venues.find((v) => v.venue === "polymarket");
  assert.deepEqual([pm?.fee_status, pm?.size_micro, pm?.fee_micros, pm?.net_micros], ["masked", 100_000_000, 0, 56_000_000]);
  assert.deepEqual(r.warnings, ["fee_unknown: polymarket (masked): its fee is unknown, so it is left out of the plan; venues shows it alone, before fees"]);
  assert.deepEqual(r.skipped, []);
});

test("with both fees known, the split", async () => {
  // The context with Polymarket's fee row given (a sports row, 5%).
  const ctx = kalshiContext<{ members: Array<Record<string, unknown>> }>();
  const fee = { ...(ctx.members[0]?.fee as Record<string, unknown>) };
  Object.assign(fee, { venue: "polymarket", category: "sports", rounding: "down", taker_params: { rate_micros: 50_000, round_step_micros: 10 } });
  Object.assign(ctx.members[1] as Record<string, unknown>, { fee_status: "ok", fee, fee_category: "sports" });
  const { venues, sk } = setup(ctx);
  venues.books[PM_YES] = pmBook(
    [
      ["0.50", "40"],
      ["0.60", "100"],
    ],
    [],
    "1",
  );
  const r = await sk.quote(EVENT, { outcome: "yes", side: "buy", size: 100, venueFetch: venues.fetch, bookReaders: { kalshi: kalshiBook() } });
  // Polymarket's 40 at 0.50 nets 0.5125 a contract (fee 0.05 x 0.5 x 0.5),
  // below Kalshi's 0.537472: the split takes them, then Kalshi's 60.
  assert.equal(r.plan, "split");
  assert.deepEqual(
    r.legs.map((l) => [l.venue, l.size_micro, l.fee_micros]),
    [
      ["kalshi", 60_000_000, 1_048_320],
      ["polymarket", 40_000_000, 500_000],
    ],
  );
  assert.deepEqual(r.warnings, []);
});

test("an unreachable venue is named, and none reachable throws", async () => {
  const { venues, sk } = setup();
  venues.fail = new TypeError("fetch failed");
  await assert.rejects(
    sk.quote(EVENT, { outcome: "yes", side: "buy", size: 10, venueFetch: venues.fetch }),
    (err: unknown) =>
      err instanceof VenueUnreachableError && err.detail === "kalshi (TypeError: fetch failed); polymarket (TypeError: fetch failed)",
  );
  // One try per venue: nothing reads the book another way.
  assert.equal(venues.requests.length, 2);
});

test("a book the CLOB refuses is unreachable; a reader says why it cannot read", async () => {
  const { venues, sk } = setup();
  let r = await sk.quote(EVENT, { outcome: "yes", side: "buy", size: 10, venueFetch: venues.fetch, bookReaders: { kalshi: kalshiBook() } });
  assert.deepEqual(
    r.skipped.map((s) => [s.venue, s.detail]),
    [["polymarket", "clob.polymarket.com answered HTTP 404"]],
  );
  venues.books[PM_YES] = pmBook([["0.52", "100"]]);
  r = await sk.quote(EVENT, {
    outcome: "yes",
    side: "buy",
    size: 10,
    venueFetch: venues.fetch,
    bookReaders: {
      kalshi: async () => {
        throw new BookUnavailable("timed out after 10 s");
      },
    },
  });
  assert.deepEqual(
    r.skipped.map((s) => [s.venue, s.detail]),
    [["kalshi", "timed out after 10 s"]],
  );
});

test("a redirect from the CLOB is named, not followed; a timeout is named by its seconds", async () => {
  const cases: Array<[() => Response, string]> = [
    [() => new Response(null, { status: 302, headers: { Location: "https://blocked.example/" } }), "clob.polymarket.com answered HTTP 302"],
    [
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
            },
          }),
          { status: 200 },
        ),
      "clob.polymarket.com did not answer within 10 s",
    ],
    [
      () => {
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      },
      "clob.polymarket.com did not answer within 10 s",
    ],
  ];
  for (const [reply, detail] of cases) {
    const { venues, sk } = setup();
    venues.pmReply = reply;
    const r = await sk.quote(EVENT, { outcome: "yes", side: "buy", size: 10, venueFetch: venues.fetch, bookReaders: { kalshi: kalshiBook() } });
    assert.deepEqual(
      r.skipped.map((s) => [s.venue, s.detail]),
      [["polymarket", detail]],
    );
    const request = venues.requests.find((q) => new URL(q.url).host === "clob.polymarket.com");
    assert.equal(request?.redirect, "manual", "the redirect is never followed");
  }
});

test("a rule mismatch throws before any book is read, unless allowed", async () => {
  const ctx = kalshiContext<{ resolution_equal: boolean; rule_note: string }>();
  ctx.resolution_equal = false;
  const { venues, sk } = setup(ctx);
  venues.books[PM_YES] = pmBook([["0.52", "100"]]);
  await assert.rejects(
    sk.quote(EVENT, { outcome: "yes", side: "buy", size: 10, venueFetch: venues.fetch }),
    (err: unknown) => err instanceof RuleMismatchError && err.detail === ctx.rule_note,
  );
  assert.equal(venues.requests.length, 0);
  const r = await sk.quote(EVENT, { outcome: "yes", side: "buy", size: 10, venueFetch: venues.fetch, allowRuleMismatch: true });
  assert.equal(r.warnings[0], `rule_mismatch: ${ctx.rule_note}`);
});

test("a blocked member is left out unread", async () => {
  const ctx = kalshiContext<{ members: Array<Record<string, unknown>> }>();
  Object.assign(ctx.members[1] as Record<string, unknown>, { fee_status: "blocked", tokens: [], outcome_map: {}, side_yes_label: null, side_no_label: null });
  const { venues, sk } = setup(ctx);
  // Kalshi down too: no venue left, and the blocked one's book never read.
  venues.kalshiReplies[KALSHI_TICKER] = () => new Response(null, { status: 503 });
  await assert.rejects(sk.quote(EVENT, { outcome: "yes", side: "buy", size: 10, venueFetch: venues.fetch }), VenueUnreachableError);
  assert.deepEqual(new Set(venues.requests.map((q) => new URL(q.url).host)), new Set(["external-api.kalshi.com"]));
  const r = await sk.quote(EVENT, { outcome: "yes", side: "buy", size: 10, venueFetch: venues.fetch, bookReaders: { kalshi: kalshiBook() } });
  assert.deepEqual(
    r.skipped.map((s) => [s.venue, s.reason]),
    [["polymarket", "blocked"]],
  );
});

test("a blocked member is never read, even when the context kept its tokens", async () => {
  const ctx = kalshiContext<{ members: Array<Record<string, unknown>> }>();
  (ctx.members[1] as Record<string, unknown>).fee_status = "blocked";
  const { venues, sk } = setup(ctx);
  venues.books[PM_YES] = pmBook([["0.52", "100"]]);
  const r = await sk.quote(EVENT, { outcome: "yes", side: "buy", size: 10, venueFetch: venues.fetch, bookReaders: { kalshi: kalshiBook() } });
  assert.equal(venues.requests.length, 0);
  assert.deepEqual(
    r.skipped.map((s) => [s.venue, s.reason]),
    [["polymarket", "blocked"]],
  );
});

test("inputs the quote refuses", async () => {
  const { venues, sk } = setup();
  await assert.rejects(
    sk.quote(EVENT, { outcome: "maybe", side: "buy", size: 10, venueFetch: venues.fetch }),
    (err: unknown) => err instanceof InvalidQuoteInputError && err.detail === `outcome "maybe" is not one of the event's: yes, no`,
  );
  await assert.rejects(sk.quote(EVENT, { outcome: "yes", side: "buy", size: "0.0000001", venueFetch: venues.fetch }), /more than six decimals/);
  await assert.rejects(sk.quote(EVENT, { outcome: "yes", side: "hold" as "buy", size: 10, venueFetch: venues.fetch }), /neither buy nor sell/);
  assert.equal(venues.requests.length, 0);
});

test("the context alone", async () => {
  const { sk } = setup();
  const ctx = await sk.quoteContext(EVENT);
  assert.equal(ctx.event_id, EVENT);
  assert.deepEqual(
    ctx.members.map((m) => [m.venue, m.fee_status]),
    [
      ["kalshi", "ok"],
      ["polymarket", "masked"],
    ],
  );
});

// The README's quote block, held between the markers below so tsc checks it
// and node:test runs it; the first assertion keeps the two copies identical.
function readmeQuoteBlock(): string[] {
  const text = readFileSync(join(PACKAGE, "README.md"), "utf8");
  const block = [...text.matchAll(/```ts\n([\s\S]*?)\n```/g)].map((m) => m[1] as string).find((b) => b.includes("sk.quote("));
  assert.ok(block, "the README has a quote block");
  return block.split("\n");
}

function heldQuoteBlock(): string[] {
  const lines = readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n");
  const start = lines.findIndex((l) => l.trim() === "// QUOTE-START");
  const end = lines.findIndex((l) => l.trim() === "// QUOTE-END");
  assert.ok(start >= 0 && end > start);
  const body = lines.slice(start + 1, end);
  const indent = Math.min(...body.filter((l) => l.trim() !== "").map((l) => l.length - l.trimStart().length));
  return body.map((l) => l.slice(Math.min(indent, l.length - l.trimStart().length)));
}

test("the README's quote block is the one below, and it runs against the mocks", async () => {
  assert.deepEqual(heldQuoteBlock(), readmeQuoteBlock());
  // The docs' context as served: Limitless has no book reader in this client,
  // so it is left out, and Polymarket, its fee known, takes the whole size.
  const { venues, sk } = setup(golden("quote_context"));
  venues.books[PM_YES] = pmBook([["0.52", "200"]]);
  const printed: unknown[][] = [];
  const log = console.log;
  const globalFetch = globalThis.fetch;
  console.log = (...args: unknown[]) => {
    printed.push(args);
  };
  globalThis.fetch = venues.fetch;
  try {
    // QUOTE-START
    // The best venue, or split, for 100 contracts of "Yes" once each taker fee is
    // counted: one metered call, then each venue's book. It places nothing.
    const q = await sk.quote("st_evt_00412", { outcome: "Yes", side: "buy", size: 100 });
    console.log(q.plan, q.filled_micro, q.net_avg_price_micros, q.legs.map((leg) => [leg.venue, leg.size_micro]));
    for (const skip of q.skipped) console.log("left out:", skip.venue, skip.reason, skip.detail);
    for (const warning of q.warnings) console.log("warning:", warning);
    // QUOTE-END
  } finally {
    console.log = log;
    globalThis.fetch = globalFetch;
  }
  // Polymarket's 0.52 with its sports fee, 0.05 x 0.52 x 0.48 = 0.01248 a contract.
  assert.deepEqual(printed, [
    ["venue", 100_000_000, 532_480, [["polymarket", 100_000_000]]],
    ["left out:", "limitless", "venue_unreachable", "sk.quote has no book reader for limitless; pass one in bookReaders"],
  ]);
});

test("micros", () => {
  assert.equal(micros("0.52"), 520_000);
  assert.equal(micros("0.5200001"), 520_000);
  assert.equal(micros("0.5200001", true), 520_001);
  assert.equal(micros(100), 100_000_000);
  assert.equal(micros(0.1), 100_000);
  assert.equal(micros("1e-7", true), 1);
  assert.throws(() => micros("abc"));
});
