/**
 * The list filters, sort and order of sk.markets, sk.resolutions, sk.events
 * and sk.pairs go to the API as its query parameters, on every page, and a
 * list built without them names none of them (the API's defaults apply).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { ConfigurationError, Skewtape, type MatchedEvent } from "../src/index.js";
import { golden, MockAPI, params } from "./mock.js";

const NEW = ["status", "category", "venue_event_id", "close_after", "close_before", "q", "sort", "order", "resolved_after", "resolved_before"];

function client(api: MockAPI): Skewtape {
  return new Skewtape({ apiKey: "st_test_key", fetch: api.fetch, sleep: async () => {} });
}

function sent(api: MockAPI, path: string): URLSearchParams[] {
  return api.to(path).map(params);
}

function twoPages(api: MockAPI, path: string, name: string): number {
  const rows = golden<{ data: unknown[] }>(name).data;
  api.pages[path] = [
    { data: rows, next_cursor: "c2" },
    { _cursor: "c2", data: rows, next_cursor: null },
  ];
  return rows.length;
}

test("markets: every filter, sort and order go out on every page", async () => {
  const api = new MockAPI();
  const n = twoPages(api, "/v1/markets", "markets");
  const markets = await client(api)
    .markets({
      venue: "kalshi",
      status: ["open", "closed"],
      category: ["Politics", "Sports"],
      venueEventId: "KXEVENT-26NOV03",
      closeAfter: new Date("2026-11-01T00:00:00Z"),
      closeBefore: "2026-11-08T12:30:00Z",
      q: '"rate cut" -june',
      sort: "close_at",
      order: "desc",
    })
    .toArray();
  assert.equal(markets.length, 2 * n);
  const [first, second] = sent(api, "/v1/markets");
  assert.equal(first!.has("cursor"), false);
  assert.equal(second!.get("cursor"), "c2");
  for (const q of [first!, second!]) {
    assert.equal(q.get("venue"), "kalshi");
    assert.deepEqual(q.getAll("status"), ["open", "closed"]);
    assert.deepEqual(q.getAll("category"), ["Politics", "Sports"]);
    assert.equal(q.get("venue_event_id"), "KXEVENT-26NOV03");
    assert.equal(q.get("close_after"), "2026-11-01T00:00:00.000Z");
    // A string goes out as given.
    assert.equal(q.get("close_before"), "2026-11-08T12:30:00Z");
    assert.equal(q.get("q"), '"rate cut" -june');
    assert.equal(q.get("sort"), "close_at");
    assert.equal(q.get("order"), "desc");
  }
});

test("markets: each sort value", async () => {
  const api = new MockAPI();
  const sk = client(api);
  for (const sort of ["venue", "close_at", "updated_at", "first_seen_at"] as const) {
    await sk.markets({ sort, order: "asc" }).toArray();
    const q = sent(api, "/v1/markets").at(-1)!;
    assert.equal(q.get("sort"), sort);
    assert.equal(q.get("order"), "asc");
  }
});

test("a list without the new options names none of them", async () => {
  const api = new MockAPI();
  const sk = client(api);
  await sk.markets({ venue: "kalshi" }).toArray();
  await sk.resolutions({ venue: "kalshi" }).toArray();
  await sk.events().toArray();
  await sk.pairs().toArray();
  for (const path of ["/v1/markets", "/v1/resolutions", "/v1/matched_events"]) {
    for (const q of sent(api, path)) assert.deepEqual(NEW.filter((k) => q.has(k)), [], `${path} sent ${q.toString()}`);
  }
});

test("markets: resolved true is status resolved, filtered on the server, one request per page", async () => {
  const api = new MockAPI();
  const n = twoPages(api, "/v1/markets", "markets");
  // The API filters: what it returns is what the client gives, page by page.
  assert.equal((await client(api).markets({ venue: "kalshi", resolved: true }).toArray()).length, 2 * n);
  const pages = sent(api, "/v1/markets");
  assert.equal(pages.length, 2);
  for (const q of pages) assert.deepEqual(q.getAll("status"), ["resolved"]);
});

test("markets: resolved false is the three other statuses, and no filter on the client", async () => {
  const api = new MockAPI();
  // The sample's markets are resolved; the mock does not filter, and the
  // client keeps every row the API gave.
  const n = golden<{ data: unknown[] }>("markets").data.length;
  assert.equal((await client(api).markets({ resolved: false }).toArray()).length, n);
  assert.deepEqual(sent(api, "/v1/markets").at(-1)!.getAll("status"), ["open", "closed", "voided"]);
});

test("markets: resolved and status together are refused before any request", () => {
  const api = new MockAPI();
  const sk = client(api);
  for (const resolved of [true, false]) {
    assert.throws(() => sk.markets({ resolved, status: ["open"] }), (err: unknown) => err instanceof ConfigurationError && /resolved or status/.test(err.message));
  }
  assert.equal(api.requests.length, 0);
});

test("resolutions: the resolved window, sort and order go out on every page", async () => {
  const api = new MockAPI();
  const n = twoPages(api, "/v1/resolutions", "resolutions");
  const sk = client(api);
  const rows = await sk
    .resolutions({
      venue: "kalshi",
      resolvedAfter: new Date("2026-11-01T00:00:00Z"),
      resolvedBefore: "2026-11-03T00:00:00Z",
      sort: "resolved_at",
      order: "desc",
    })
    .toArray();
  assert.equal(rows.length, 2 * n);
  const pages = sent(api, "/v1/resolutions");
  assert.equal(pages[1]!.get("cursor"), "c2");
  for (const q of pages) {
    assert.equal(q.get("resolved_after"), "2026-11-01T00:00:00.000Z");
    assert.equal(q.get("resolved_before"), "2026-11-03T00:00:00Z");
    assert.equal(q.get("sort"), "resolved_at");
    assert.equal(q.get("order"), "desc");
  }
  await sk.resolutions({ sort: "venue", order: "asc" }).toArray();
  const last = sent(api, "/v1/resolutions").at(-1)!;
  assert.equal(last.get("sort"), "venue");
  assert.equal(last.get("order"), "asc");
});

test("matched event lists (sk.events, sk.pairs): sort and order go out on every page", async () => {
  const api = new MockAPI();
  const event = golden<MatchedEvent>("matched_event");
  api.pages["/v1/matched_events"] = [
    { data: [event], next_cursor: "c2" },
    { _cursor: "c2", data: [{ ...event, event_id: "st_evt_00002" }], next_cursor: null },
  ];
  const sk = client(api);
  const ids = (await sk.events({ sort: "published_at", order: "desc" }).toArray()).map((e) => e.event_id);
  assert.deepEqual(ids, [event.event_id, "st_evt_00002"]);
  for (const q of sent(api, "/v1/matched_events")) {
    assert.equal(q.get("sort"), "published_at");
    assert.equal(q.get("order"), "desc");
  }
  api.requests.length = 0;
  // sk.pairs reads /v1/matched_events with the same options.
  assert.equal((await sk.pairs({ sort: "event_id", order: "asc" }).toArray()).length, 2);
  const pages = sent(api, "/v1/matched_events");
  assert.equal(pages.length, 2);
  for (const q of pages) {
    assert.equal(q.get("sort"), "event_id");
    assert.equal(q.get("order"), "asc");
  }
});

test("resolutionLedger: every filter goes out on every page, and get reads one entry with its steps", async () => {
  const api = new MockAPI();
  const n = twoPages(api, "/v1/resolution_ledger", "resolution_ledger");
  const sk = client(api);
  const rows = await sk
    .resolutionLedger({
      venue: "polymarket",
      agreement: "disagreed",
      disputed: true,
      reversed: false,
      resolvedAfter: new Date("2026-11-01T00:00:00Z"),
      resolvedBefore: "2026-11-08T00:00:00Z",
    })
    .toArray();
  assert.equal(rows.length, 2 * n);
  assert.equal(rows[0]!.agreement, "agreed");
  const pages = sent(api, "/v1/resolution_ledger");
  assert.equal(pages[1]!.get("cursor"), "c2");
  for (const q of pages) {
    assert.equal(q.get("venue"), "polymarket");
    assert.equal(q.get("agreement"), "disagreed");
    assert.equal(q.get("disputed"), "true");
    assert.equal(q.get("reversed"), "false");
    assert.equal(q.get("resolved_after"), "2026-11-01T00:00:00.000Z");
    assert.equal(q.get("resolved_before"), "2026-11-08T00:00:00Z");
  }
  await sk.resolutionLedger().toArray();
  const bare = sent(api, "/v1/resolution_ledger").at(-1)!;
  for (const k of ["venue", "agreement", "disputed", "reversed", "resolved_after", "resolved_before"]) {
    assert.equal(bare.get(k), null, k);
  }
  const entry = await sk.resolutionLedger.get("st_evt_00412");
  assert.equal(entry.members[0]!.steps!.length, golden<{ members: Array<{ steps: unknown[] }> }>("resolution_ledger_event").members[0]!.steps.length);
});
