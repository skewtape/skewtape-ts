/**
 * limit is the most items a list returns, and pageSize how many one request
 * asks for (0.1.13). Until 0.1.12 limit was the page size and a list always
 * ran to its end, so sk.markets({ limit: 2 }).toArray() read every market,
 * two at a time.
 *
 * The rules are tested on Paginated with a counted fetch, then through the
 * client's own requests against a mock that pages by limit and cursor as the
 * API does, and on the Kalshi client's two lists.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { ConfigurationError, DEFAULT_PAGE_SIZE, Kalshi, MAX_PAGE_SIZE, Paginated, Skewtape, type ListOptions, type MatchedEvent, type Page } from "../src/index.js";
import { KALSHI_PREFIX, KalshiMock } from "./kalshi_mock.js";
import { golden, MockAPI, params } from "./mock.js";

/**
 * A list of n numbers served a page at a time, as the API serves one: at
 * most size items from the cursor, and the cursor of the next page while
 * items are left. It keeps the size each request asked for. short serves
 * that many at most, whatever is asked, as a server that pages smaller than
 * asked would. As the API does, it refuses a size outside 1 to 1,000; and it
 * refuses to be read past its end over and over, so a list that does not
 * stop fails its test where it would spin.
 */
class Source {
  readonly sizes: number[] = [];
  readonly cursors: Array<string | undefined> = [];

  constructor(
    private readonly n: number,
    private readonly short?: number,
  ) {}

  readonly fetch = async (cursor: string | undefined, size: number): Promise<Page<number>> => {
    assert.ok(Number.isInteger(size) && size >= 1 && size <= MAX_PAGE_SIZE, `a request for ${size} items: the API serves 1 to ${MAX_PAGE_SIZE}`);
    assert.ok(this.sizes.length <= this.n, `request ${this.sizes.length + 1} of a list of ${this.n}: it does not end`);
    this.sizes.push(size);
    this.cursors.push(cursor);
    const start = Number(cursor ?? 0);
    const end = Math.min(start + (this.short === undefined ? size : Math.min(size, this.short)), this.n);
    return { items: range(start, end), nextCursor: end < this.n ? String(end) : null };
  };
}

function range(start: number, end: number): number[] {
  return Array.from({ length: end - start }, (_, i) => start + i);
}

async function collect<T>(pages: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const page of pages) out.push(page);
  return out;
}

test("limit 2 is two items in one request", async () => {
  const src = new Source(5_000);
  assert.deepEqual(await new Paginated(src.fetch, undefined, { limit: 2 }).toArray(), [0, 1]);
  assert.deepEqual(src.sizes, [2], "one request, asking for the two");
});

test("a limit with a page size asks for what is left last", async () => {
  const src = new Source(5_000);
  const got = await new Paginated(src.fetch, undefined, { limit: 250, pageSize: 100 }).toArray();
  assert.deepEqual(got, range(0, 250));
  assert.deepEqual(src.sizes, [100, 100, 50], "three requests, the last asking 50");
  assert.deepEqual(src.cursors, [undefined, "100", "200"]);
});

test("a limit without a page size is one request up to the largest page", async () => {
  let src = new Source(5_000);
  assert.equal((await new Paginated(src.fetch, undefined, { limit: 250 }).toArray()).length, 250);
  assert.deepEqual(src.sizes, [250]);
  src = new Source(5_000);
  assert.equal((await new Paginated(src.fetch, undefined, { limit: MAX_PAGE_SIZE }).toArray()).length, MAX_PAGE_SIZE);
  assert.deepEqual(src.sizes, [1000]);
  src = new Source(5_000);
  assert.deepEqual(await new Paginated(src.fetch, undefined, { limit: 2_500 }).toArray(), range(0, 2_500));
  assert.deepEqual(src.sizes, [1000, 1000, 500], "past the largest page: as few requests as it takes");
});

test("no limit is every item in default pages", async () => {
  let src = new Source(230);
  assert.deepEqual(await new Paginated(src.fetch).toArray(), range(0, 230));
  assert.equal(DEFAULT_PAGE_SIZE, 100);
  assert.deepEqual(src.sizes, [100, 100, 100]);
  src = new Source(2_300);
  assert.deepEqual(await new Paginated(src.fetch, undefined, { pageSize: 1000 }).toArray(), range(0, 2_300));
  assert.deepEqual(src.sizes, [1000, 1000, 1000], "pageSize changes the requests, not the items");
});

test("first is one request for one item", async () => {
  let src = new Source(5_000);
  assert.equal(await new Paginated(src.fetch).first(), 0);
  assert.deepEqual(src.sizes, [1]);
  src = new Source(5_000);
  assert.equal(await new Paginated(src.fetch, undefined, { limit: 50, pageSize: 25 }).first(), 0);
  assert.deepEqual(src.sizes, [1]);
  src = new Source(0);
  assert.equal(await new Paginated(src.fetch).first(), undefined);
  assert.deepEqual(src.sizes, [1]);
});

test("a limit past the end stops at the end", async () => {
  let src = new Source(30);
  assert.deepEqual(await new Paginated(src.fetch, undefined, { limit: 100 }).toArray(), range(0, 30));
  assert.deepEqual(src.sizes, [100], "the last page has no cursor: no request after it");
  src = new Source(250);
  assert.deepEqual(await new Paginated(src.fetch, undefined, { limit: 400, pageSize: 100 }).toArray(), range(0, 250));
  assert.deepEqual(src.sizes, [100, 100, 100]);
});

test("a server that pages smaller is asked for what is left", async () => {
  const src = new Source(5_000, 40);
  assert.deepEqual(await new Paginated(src.fetch, undefined, { limit: 100 }).toArray(), range(0, 100));
  assert.deepEqual(src.sizes, [100, 60, 20]);
});

test("pages stop at the limit and say where to go on", async () => {
  const src = new Source(5_000);
  let pages = await collect(new Paginated(src.fetch, undefined, { limit: 250, pageSize: 100 }).pages());
  assert.deepEqual(pages.map((p) => p.items.length), [100, 100, 50]);
  assert.deepEqual(pages.map((p) => p.nextCursor), ["100", "200", "250"], "the last page ends where the API's does: its cursor goes on from there");
  assert.deepEqual((await collect(new Paginated(new Source(5_000).fetch, undefined, { limit: 3 }).pages()))[0]!.items, [0, 1, 2]);

  // A server that sends more than asked: the page is cut, and its cursor,
  // which would skip what was cut, is not passed on.
  let calls = 0;
  const generous = async (): Promise<Page<number>> => {
    calls += 1;
    assert.ok(calls <= 3, "a list of 4 from pages of 10 does not end");
    return { items: range(0, 10), nextCursor: "10" };
  };
  pages = await collect(new Paginated(generous, undefined, { limit: 4 }).pages());
  assert.deepEqual(pages, [{ items: [0, 1, 2, 3], nextCursor: null }]);
  assert.equal(calls, 1);
});

test("a filtered list asks for whole pages and counts what it keeps", async () => {
  let src = new Source(5_000);
  assert.deepEqual(await new Paginated(src.fetch, (n) => n % 2 === 0, { limit: 3 }).toArray(), [0, 2, 4]);
  assert.deepEqual(src.sizes, [100], "the filter runs here: a page of two would keep one");
  src = new Source(5_000);
  assert.deepEqual(await new Paginated(src.fetch, (n) => n % 150 === 149, { limit: 2, pageSize: 100 }).toArray(), [149, 299]);
  assert.deepEqual(src.sizes, [100, 100, 100]);
  src = new Source(5_000);
  const pages = await collect(new Paginated(src.fetch, (n) => n % 2 === 0, { limit: 3 }).pages());
  assert.deepEqual(pages[0], { items: [0, 2, 4], nextCursor: null }, "cut inside the API's page");
  src = new Source(300);
  assert.equal(await new Paginated(src.fetch, (n) => n > 150).first(), 151);
  assert.deepEqual(src.sizes, [100, 100]);
});

test("a limit that is no count is refused before any request", () => {
  for (const limit of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, "2" as unknown as number, true as unknown as number]) {
    const src = new Source(10);
    assert.throws(
      () => new Paginated(src.fetch, undefined, { limit }),
      (err: unknown) => err instanceof ConfigurationError && /limit is the most items/.test(err.message),
      String(limit),
    );
    assert.deepEqual(src.sizes, []);
  }
});

test("a page size the API does not serve is refused before any request", async () => {
  for (const pageSize of [0, -5, 1001, 1.5, Number.NaN, "100" as unknown as number, true as unknown as number]) {
    const src = new Source(10);
    assert.throws(
      () => new Paginated(src.fetch, undefined, { pageSize }),
      (err: unknown) => err instanceof ConfigurationError && err.message === "pageSize is how many items one request asks for: 1 to 1000",
      String(pageSize),
    );
    assert.deepEqual(src.sizes, []);
  }
  assert.deepEqual(await new Paginated(new Source(10).fetch, undefined, { pageSize: 1 }).toArray(), range(0, 10));
  assert.deepEqual(await new Paginated(new Source(10).fetch, undefined, { pageSize: 1000 }).toArray(), range(0, 10));
});

test("what was asked can be read back", () => {
  let p = new Paginated(new Source(1).fetch, undefined, { limit: 7, pageSize: 3 });
  assert.deepEqual([p.limit, p.pageSize], [7, 3]);
  p = new Paginated(new Source(1).fetch);
  assert.deepEqual([p.limit, p.pageSize], [undefined, undefined]);
});

// ---- through the client's own requests -------------------------------------

const SINCE = "2026-11-01T00:00:00Z";
const UNTIL = "2026-11-02T00:00:00Z";

function client(api: MockAPI): Skewtape {
  return new Skewtape({ apiKey: "st_test_key", fetch: api.fetch, sleep: async () => {} });
}

/** n markets in the golden's shape, each with its own id. */
function many(n: number): Array<Record<string, unknown>> {
  const row = golden<{ data: Array<Record<string, unknown>> }>("markets").data[0]!;
  return range(0, n).map((i) => ({ ...row, market_id: `KXMANY-${String(i).padStart(4, "0")}` }));
}

/** The limit each request to path carried. */
function asked(api: MockAPI, path: string): Array<string | null> {
  return api.to(path).map((r) => params(r).get("limit"));
}

test("markets: limit 2 is two markets in one call", async () => {
  const api = new MockAPI();
  api.paged["/v1/markets"] = many(730);
  const markets = await client(api).markets({ limit: 2 }).toArray();
  assert.deepEqual(markets.map((m) => m.market_id), ["KXMANY-0000", "KXMANY-0001"]);
  assert.deepEqual(asked(api, "/v1/markets"), ["2"], "one call, where 0.1.12 made 365");
});

test("markets: a limit with a page size", async () => {
  const api = new MockAPI();
  api.paged["/v1/markets"] = many(730);
  const markets = await client(api).markets({ limit: 250, pageSize: 100 }).toArray();
  assert.deepEqual(markets.map((m) => m.market_id), range(0, 250).map((i) => `KXMANY-${String(i).padStart(4, "0")}`));
  assert.deepEqual(asked(api, "/v1/markets"), ["100", "100", "50"]);
  assert.deepEqual(api.to("/v1/markets").map((r) => params(r).get("cursor")), [null, "100", "200"]);
});

test("markets: without a limit every page is iterated", async () => {
  const api = new MockAPI();
  api.paged["/v1/markets"] = many(730);
  const sk = client(api);
  assert.equal((await sk.markets().toArray()).length, 730);
  assert.deepEqual(asked(api, "/v1/markets"), Array(8).fill("100"));
  api.requests.length = 0;
  assert.equal((await sk.markets({ pageSize: 500 }).toArray()).length, 730);
  assert.deepEqual(asked(api, "/v1/markets"), ["500", "500"]);
});

test("markets: first is one call", async () => {
  const api = new MockAPI();
  api.paged["/v1/markets"] = many(730);
  const first = await client(api).markets().first();
  assert.equal(first?.market_id, "KXMANY-0000");
  assert.deepEqual(asked(api, "/v1/markets"), ["1"]);
});

test("every list takes the limit and the page size", async () => {
  const window = { venue: "kalshi", marketId: "KXSAMPLE-26NOV05-A", since: SINCE, until: UNTIL };
  const lists: Array<[string, string, (sk: Skewtape, o: ListOptions) => { toArray(): Promise<unknown[]> }]> = [
    ["matched_events", "/v1/matched_events", (sk, o) => sk.events(o)],
    ["fills", "/v1/fills", (sk, o) => sk.fills({ ...window, ...o })],
    ["candles", "/v1/candles", (sk, o) => sk.candles({ ...window, res: "1h", ...o })],
    ["resolutions", "/v1/resolutions", (sk, o) => sk.resolutions(o)],
    ["fees", "/v1/fees", (sk, o) => sk.fees(o)],
  ];
  for (const [name, path, list] of lists) {
    const api = new MockAPI();
    const sk = client(api);
    const row = golden<{ data: Array<Record<string, unknown>> }>(name).data[0]!;
    api.paged[path] = Array(40).fill(row);
    assert.equal((await list(sk, { limit: 2 }).toArray()).length, 2, name);
    assert.deepEqual(asked(api, path), ["2"], name);
    api.requests.length = 0;
    assert.equal((await list(sk, { limit: 25, pageSize: 10 }).toArray()).length, 25, name);
    assert.deepEqual(asked(api, path), ["10", "10", "5"], name);
    api.requests.length = 0;
    assert.equal((await list(sk, { pageSize: 30 }).toArray()).length, 40, name);
    assert.deepEqual(asked(api, path), ["30", "30"], name);
    assert.throws(() => list(sk, { limit: 0 }), ConfigurationError, name);
    assert.throws(() => list(sk, { pageSize: 1001 }), ConfigurationError, name);
  }
});

test("sk.pairs caps what it returns and asks for whole pages", async () => {
  const api = new MockAPI();
  const sk = client(api);
  const event = golden<MatchedEvent>("matched_event");
  const three = { ...event, event_id: "st_evt_three", members: [...event.members, { ...event.members[0]!, venue: "predictfun" }] };
  const two = range(0, 5).map((i) => ({ ...event, event_id: `st_evt_two_${i}` }));
  api.paged["/v1/matched_events"] = [three, two[0]!, three, two[1]!, two[2]!, two[3]!, two[4]!];
  assert.deepEqual((await sk.pairs({ limit: 2 }).toArray()).map((e) => e.event_id), ["st_evt_two_0", "st_evt_two_1"]);
  assert.deepEqual(asked(api, "/v1/matched_events"), ["100"], "the filter runs here: a page of two events would keep one");
  api.requests.length = 0;
  assert.deepEqual((await sk.pairs({ limit: 2, pageSize: 3 }).toArray()).map((e) => e.event_id), ["st_evt_two_0", "st_evt_two_1"]);
  assert.deepEqual(asked(api, "/v1/matched_events"), ["3", "3"]);
  api.requests.length = 0;
  assert.equal((await sk.pairs().toArray()).length, 5);
});

test("the Kalshi lists take the limit too", async () => {
  type Markets = { markets: Array<{ ticker: string }> };
  const api = new KalshiMock();
  const k = new Kalshi({ fetch: api.fetch, sleep: async () => {}, now: () => 1794427260_000 });
  const page1 = golden<Markets>("kalshi/markets_page1").markets;
  const markets = await k.markets({ status: "open", limit: 2 }).toArray();
  assert.deepEqual(markets.map((m) => m.ticker), page1.slice(0, 2).map((m) => m.ticker));
  assert.equal(api.requests.length, 1);
  assert.equal(new URL(api.requests[0]!.url).pathname, `${KALSHI_PREFIX}/markets`);
  assert.equal(params(api.requests[0]!).get("limit"), "2");
  assert.equal(params(api.requests[0]!).has("cursor"), false);

  api.requests.length = 0;
  assert.equal((await k.trades({ ticker: "KXSAMPLE-26NOV05-A", limit: 1 }).toArray()).length, 1);
  assert.deepEqual(api.requests.map((r) => params(r).get("limit")), ["1"]);

  api.requests.length = 0;
  assert.notEqual(await k.markets({ status: "open" }).first(), undefined);
  assert.deepEqual(api.requests.map((r) => params(r).get("limit")), ["1"]);

  api.requests.length = 0;
  const everything = await k.markets({ status: "open" }).toArray();
  assert.equal(everything.length, page1.length + golden<Markets>("kalshi/markets_page2").markets.length);
  assert.deepEqual(api.requests.map((r) => params(r).get("limit")), ["100", "100"], "no limit: every page");
  assert.throws(() => k.trades({ limit: 0 }), ConfigurationError);
});
