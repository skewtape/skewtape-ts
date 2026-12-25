import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AuthenticationError,
  BlockedError,
  ConfigurationError,
  DEFAULT_BASE_URL,
  ForbiddenPlanError,
  NotFoundError,
  QuotaExceededError,
  RateLimitError,
  ServerError,
  Skewtape,
  SkewtapeError,
  VERSION,
  type MatchedEvent,
} from "../src/index.js";
import { golden, MockAPI, params } from "./mock.js";

function client(api: MockAPI, sleeps: number[] = []): Skewtape {
  return new Skewtape({
    apiKey: "st_test_key",
    fetch: api.fetch,
    sleep: async (s) => {
      sleeps.push(s);
    },
  });
}

test("the key comes from the argument or the environment; every request carries it and the user agent", async () => {
  const api = new MockAPI();
  const saved = process.env.SKEWTAPE_API_KEY;
  delete process.env.SKEWTAPE_API_KEY;
  try {
    assert.throws(() => new Skewtape({ fetch: api.fetch }), ConfigurationError);
    process.env.SKEWTAPE_API_KEY = "st_env";
    const sk = new Skewtape({ fetch: api.fetch });
    await sk.venues();
  } finally {
    if (saved === undefined) delete process.env.SKEWTAPE_API_KEY;
    else process.env.SKEWTAPE_API_KEY = saved;
  }
  const sent = api.requests.at(-1)!;
  assert.equal(sent.headers.get("x-api-key"), "st_env");
  assert.equal(sent.headers.get("user-agent"), `skewtape-ts/${VERSION}`);
  assert.equal(sent.url, `${DEFAULT_BASE_URL}/v1/venues`);
});

test("markets: the page's items, the query, get, and the Polymarket row served whole", async () => {
  const api = new MockAPI();
  const sk = client(api);
  const markets = await sk.markets({ venue: "limitless" }).toArray();
  const want = golden<{ data: Array<{ market_id: string }> }>("markets").data.map((m) => m.market_id);
  assert.deepEqual(markets.map((m) => m.market_id), want);
  assert.equal(params(api.requests.at(-1)!).get("venue"), "limitless");
  assert.ok(params(api.requests.at(-1)!).has("limit"));
  const first = await sk.markets.get("limitless", markets[0]!.market_id);
  assert.equal(first.market_id, markets[0]!.market_id);
  assert.equal(first.fee_category, null, "a Limitless market has no fee category: its venue's * row prices it");
  const poly = markets.find((m) => m.venue === "polymarket")!;
  const wantPoly = golden<{ data: Array<{ venue: string; question: string | null }> }>("markets").data.find((m) => m.venue === "polymarket")!;
  assert.equal(poly.blocked, false);
  assert.equal(poly.block_reason_code, null);
  assert.equal(poly.question, wantPoly.question);
});

test("events paginate across cursors; pages(), first() and get", async () => {
  const api = new MockAPI();
  const event = golden<MatchedEvent>("matched_event");
  const second = { ...event, event_id: "st_evt_00002", confidence: 0.91 };
  api.pages["/v1/matched_events"] = [
    { data: [event], next_cursor: "c2" },
    { _cursor: "c2", data: [second], next_cursor: null },
  ];
  const sk = client(api);
  const ids: string[] = [];
  for await (const e of sk.events({ q: "Zürich rate", minConfidence: 0.9, resolutionEqual: true, matchedAfterResolution: false })) ids.push(e.event_id);
  assert.deepEqual(ids, [event.event_id, "st_evt_00002"]);
  const [first, next] = api.to("/v1/matched_events");
  assert.equal(params(first!).get("q"), "Zürich rate");
  assert.equal(params(next!).get("q"), "Zürich rate");
  assert.equal(params(first!).get("min_confidence"), "0.9");
  assert.equal(params(first!).get("resolution_equal"), "true");
  assert.equal(params(first!).get("matched_after_resolution"), "false");
  assert.equal(params(first!).has("cursor"), false);
  assert.equal(params(next!).get("cursor"), "c2");
  const pages = [];
  for await (const p of sk.events({ minConfidence: 0.9 }).pages()) pages.push(p);
  assert.deepEqual(pages.map((p) => p.nextCursor), ["c2", null]);
  assert.equal(pages[0]!.items.length, 1);
  const got = await sk.events.get(event.event_id);
  assert.equal(got.question_canonical, event.question_canonical);
  assert.equal(got.members[0]!.venue, "limitless");
  assert.equal((await sk.events({ minConfidence: 0.9 }).first())!.event_id, event.event_id);
});

test("pairs are the events with exactly two active members", async () => {
  const api = new MockAPI();
  const event = golden<MatchedEvent>("matched_event");
  const three = { ...event, event_id: "st_evt_three", members: [...event.members, { ...event.members[0]!, venue: "predictfun" }] };
  const inactive = { ...event, event_id: "st_evt_inactive", members: [event.members[0]!, { ...event.members[1]!, status: "inactive" as const }] };
  api.pages["/v1/matched_events"] = [{ data: [event, three, inactive], next_cursor: null }];
  const sk = client(api);
  assert.deepEqual((await sk.pairs().toArray()).map((e) => e.event_id), [event.event_id]);
  assert.equal((await sk.pairs.get(event.event_id)).event_id, event.event_id);
  api.pages["/v1/matched_events/st_evt_three"] = [{ ...three }];
  await assert.rejects(sk.pairs.get("st_evt_three"), NotFoundError);
});

test("fills: since and until become from and to, the leg defaults to maker", async () => {
  const api = new MockAPI();
  const sk = client(api);
  const since = new Date("2026-11-01T00:00:00Z");
  const until = new Date("2026-11-02T00:00:00Z");
  const fills = await sk.fills({ eventId: "st_evt_00412", since, until }).toArray();
  assert.equal(fills.length, golden<{ data: unknown[] }>("fills").data.length);
  let q = params(api.requests.at(-1)!);
  assert.equal(q.get("event_id"), "st_evt_00412");
  assert.ok(q.get("from")!.startsWith("2026-11-01T00:00:00"));
  assert.ok(q.get("to")!.startsWith("2026-11-02T00:00:00"));
  assert.equal(q.get("leg"), "maker");
  await sk.fills({ venue: "polymarket", marketId: "0x8b2e5f0c4d7a19e3b6f2c8a0d4e7b1f39c5a2d8e6b0f4c7a1d9e3b5f8c2a6d40", since, leg: "all" }).toArray();
  q = params(api.requests.at(-1)!);
  assert.equal(q.get("leg"), "all");
  assert.ok(q.has("to"), "until defaults to now");
});

test("candles, resolutions, fees and venues", async () => {
  const api = new MockAPI();
  const sk = client(api);
  const since = new Date("2026-11-01T00:00:00Z");
  const candles = await sk.candles({ venue: "polymarket", marketId: "0x8b2e5f0c4d7a19e3b6f2c8a0d4e7b1f39c5a2d8e6b0f4c7a1d9e3b5f8c2a6d40", res: "1h", since }).toArray();
  assert.equal(candles.length, golden<{ data: unknown[] }>("candles").data.length);
  assert.equal(params(api.requests.at(-1)!).get("res"), "1h");
  assert.equal((await sk.resolutions({ venue: "limitless" }).toArray()).length, golden<{ data: unknown[] }>("resolutions").data.length);
  const fees = await sk.fees({ venue: "polymarket" }).toArray();
  assert.equal(fees[0]!.venue, golden<{ data: Array<{ venue: string }> }>("fees").data[0]!.venue);
  const venues = await sk.venues();
  assert.deepEqual(venues.map((v) => v.key), golden<{ data: Array<{ key: string }> }>("venues").data.map((v) => v.key));
});

test("a 429 is retried after Retry-After, then given up as RateLimitError", async () => {
  const api = new MockAPI();
  const sleeps: number[] = [];
  const sk = client(api, sleeps);
  api.rateLimitNext = 2;
  api.retryAfter = "3";
  const venues = await sk.venues();
  assert.equal(venues.length, golden<{ data: unknown[] }>("venues").data.length);
  assert.deepEqual(sleeps, [3, 3]);
  assert.equal(api.to("/v1/venues").length, 3);
  api.rateLimitNext = 10;
  sleeps.length = 0;
  api.retryAfter = "2";
  await assert.rejects(sk.venues(), (err: unknown) => {
    assert.ok(err instanceof RateLimitError);
    assert.equal(err.status, 429);
    assert.equal(err.code, "rate_limited");
    assert.equal(err.retryAfter, 2);
    return true;
  });
  assert.equal(sleeps.length, 3, "maxRetries defaults to 3");
});

test("errors carry the envelope", async () => {
  const api = new MockAPI();
  const sk = client(api);
  const forbidden = golden<{ error: { plan: string; upgrade_url: string } }>("error_forbidden_plan");
  api.errors["/v1/fills"] = [403, forbidden];
  await assert.rejects(sk.fills({ venue: "polymarket", since: new Date("2026-11-01T00:00:00Z") }).toArray(), (err: unknown) => {
    assert.ok(err instanceof ForbiddenPlanError);
    assert.equal(err.status, 403);
    assert.equal(err.code, "forbidden_plan");
    assert.equal(err.plan, forbidden.error.plan);
    assert.ok(forbidden.error.upgrade_url);
    assert.equal(err.upgradeUrl, forbidden.error.upgrade_url);
    assert.ok(err.docsUrl!.endsWith("#forbidden_plan"));
    assert.ok(err.toString().includes(err.message) && err.toString().includes("forbidden_plan"));
    return true;
  });
  api.errors["/v1/venues"] = [401, { error: { code: "unauthorized", message: "No valid API key.", docs_url: "https://docs.skewtape.com/errors#unauthorized", request_id: "req_1" } }];
  await assert.rejects(sk.venues(), AuthenticationError);
  api.errors["/v1/markets"] = [403, { error: { code: "blocked", message: "Withheld.", docs_url: "", request_id: "req_2", block_reason_code: "geo_policy" } }];
  await assert.rejects(sk.markets({ venue: "limitless" }).toArray(), (err: unknown) => {
    assert.ok(err instanceof BlockedError);
    assert.equal(err.blockReasonCode, "geo_policy");
    return true;
  });
  await assert.rejects(sk.events.get("st_evt_missing"), NotFoundError);
  api.errors["/v1/fees"] = [500, {}];
  await assert.rejects(sk.fees().toArray(), (err: unknown) => {
    assert.ok(err instanceof ServerError);
    assert.equal(err.requestId, "req_err", "the header's request id when the body has none");
    return true;
  });
});

test("a quota_exceeded 429 is thrown at once, with resets_at and upgrade_url", async () => {
  const api = new MockAPI();
  const sleeps: number[] = [];
  const sk = client(api, sleeps);
  api.errors["/v1/venues"] = [
    429,
    {
      error: {
        code: "quota_exceeded",
        message: "Monthly call quota reached. It resets at resets_at, or upgrade for a higher limit.",
        docs_url: "https://docs.skewtape.com/errors#quota_exceeded",
        request_id: "req_quota",
        resets_at: "2026-12-01T00:00:00Z",
        upgrade_url: "https://skewtape.com/pricing",
      },
    },
  ];
  await assert.rejects(sk.venues(), (err: unknown) => {
    assert.ok(err instanceof QuotaExceededError);
    assert.equal(err.status, 429);
    assert.equal(err.code, "quota_exceeded");
    assert.equal(err.resetsAt, "2026-12-01T00:00:00Z");
    assert.equal(err.upgradeUrl, "https://skewtape.com/pricing");
    assert.equal(err.retryAfter, undefined);
    return true;
  });
  assert.deepEqual(sleeps, [], "a quota is not a rate: retrying cannot help before resets_at");
  assert.equal(api.to("/v1/venues").length, 1);
  // A 429 with no envelope at all (a proxy's) is retried as a rate limit.
  api.errors["/v1/fees"] = [429, {}];
  await assert.rejects(sk.fees().toArray(), RateLimitError);
  assert.deepEqual(sleeps, [1, 1, 1]);
});

test("a GET's 503 is sent again after Retry-After, then thrown as ServerError", async () => {
  // The API answers 503 when it could not reach its database (a restart):
  // the key was neither accepted nor refused, so the read is sent again.
  const api = new MockAPI();
  const sleeps: number[] = [];
  const sk = client(api, sleeps);
  api.unavailableNext = 2;
  const venues = await sk.venues();
  assert.equal(venues.length, golden<{ data: unknown[] }>("venues").data.length);
  assert.deepEqual(sleeps, [5, 5]);
  assert.equal(api.to("/v1/venues").length, 3);
  api.unavailableNext = 10;
  sleeps.length = 0;
  await assert.rejects(sk.venues(), (err: unknown) => {
    assert.ok(err instanceof ServerError);
    assert.equal(err.status, 503);
    assert.equal(err.code, "internal");
    assert.equal(err.retryAfter, 5);
    assert.equal(err.requestId, "req_503");
    return true;
  });
  assert.deepEqual(sleeps, [5, 5, 5], "maxRetries, 3 by default");
  assert.equal(api.to("/v1/venues").length, 7);
});

test("a 503 without Retry-After or an envelope waits one second", async () => {
  // A proxy's 503: no Retry-After, no envelope.
  const api = new MockAPI();
  const sleeps: number[] = [];
  const sk = client(api, sleeps);
  api.unavailableNext = 1;
  api.unavailableRetryAfter = undefined;
  api.unavailableEnvelope = false;
  await sk.venues();
  assert.deepEqual(sleeps, [1]);
  api.unavailableNext = 1;
  api.unavailableRetryAfter = "0.5";
  await sk.venues();
  assert.deepEqual(sleeps, [1, 0.5]);
});

test("429s and 503s share maxRetries", async () => {
  const api = new MockAPI();
  const sleeps: number[] = [];
  const sk = client(api, sleeps);
  api.rateLimitNext = 2;
  api.unavailableNext = 2;
  await assert.rejects(sk.venues(), (err: unknown) => err instanceof ServerError && err.status === 503);
  assert.deepEqual(sleeps, [2, 2, 5], "three retries in all, then the 503 is thrown");
  const none = new Skewtape({ apiKey: "st_test_key", fetch: api.fetch, maxRetries: 0, sleep: async (s) => void sleeps.push(s) });
  api.unavailableNext = 1;
  await assert.rejects(none.venues(), (err: unknown) => err instanceof ServerError);
  assert.deepEqual(sleeps, [2, 2, 5], "maxRetries 0 sends nothing again");
});

test("the download link's POST is not sent again on a 503", async () => {
  // Each link given is logged against the account, so a POST that got a 503
  // is thrown at once rather than sent again.
  const api = new MockAPI();
  const sleeps: number[] = [];
  const sk = client(api, sleeps);
  api.unavailableNext = 1;
  await assert.rejects(sk.download.url("skewtape-delta-2026-11", "changes/markets.parquet"), (err: unknown) => err instanceof ServerError && err.status === 503);
  assert.deepEqual(sleeps, []);
  assert.deepEqual(
    api.requests.map((r) => r.method),
    ["POST"],
  );
  assert.deepEqual(api.links, []);
});

test("a lookup_rate_limited 429 is an AuthenticationError thrown at once", async () => {
  const api = new MockAPI();
  const sleeps: number[] = [];
  const sk = client(api, sleeps);
  api.errors["/v1/venues"] = [429, { error: { code: "lookup_rate_limited", message: "Too many invalid API keys from this address.", docs_url: "https://docs.skewtape.com/errors#lookup_rate_limited", request_id: "req_lk" } }];
  await assert.rejects(sk.venues(), (err: unknown) => err instanceof AuthenticationError && err.code === "lookup_rate_limited");
  assert.deepEqual(sleeps, []);
  assert.equal(api.to("/v1/venues").length, 1);
});

test("a 429 with a code this version does not know is thrown at once", async () => {
  const api = new MockAPI();
  const sleeps: number[] = [];
  const sk = client(api, sleeps);
  api.errors["/v1/venues"] = [429, { error: { code: "slow_down_later", message: "A new kind of 429.", docs_url: "", request_id: "req_new" } }];
  await assert.rejects(sk.venues(), (err: unknown) => err instanceof RateLimitError && err.code === "slow_down_later");
  assert.deepEqual(sleeps, []);
  assert.equal(api.to("/v1/venues").length, 1);
});

test("a request past the timeout is a SkewtapeError; every request carries an abort handle", async () => {
  const hanging: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  const sk = new Skewtape({ apiKey: "st_test_key", fetch: hanging, timeout: 0.01 });
  assert.equal(sk.timeout, 0.01);
  // AbortSignal.timeout's timer does not keep the event loop alive on its own
  // (a real request's socket does), so the test holds it open while it waits.
  const keepAlive = setTimeout(() => undefined, 5_000);
  try {
    await assert.rejects(sk.venues(), (err: unknown) => {
      assert.ok(err instanceof SkewtapeError && !(err instanceof RateLimitError));
      assert.match(err.message, /0\.01 s/);
      return true;
    });
  } finally {
    clearTimeout(keepAlive);
  }
  const api = new MockAPI();
  const seen: Array<AbortSignal | null | undefined> = [];
  const spy: typeof fetch = (input, init) => {
    seen.push(init?.signal);
    return api.fetch(input, init);
  };
  const plain = new Skewtape({ apiKey: "st_test_key", fetch: spy });
  assert.equal(plain.timeout, 30);
  await plain.venues();
  assert.ok(seen[0] instanceof AbortSignal, "the timeout rides on the request as an abort handle");
  assert.throws(() => new Skewtape({ apiKey: "st_test_key", timeout: 0 }), ConfigurationError);
});
