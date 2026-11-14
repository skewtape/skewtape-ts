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

test("the README quickstart is the block below, and it runs against the mock", async () => {
  assert.deepEqual(testBlock(), readmeBlock(), "the README's quickstart and this test hold the same lines");
  const api = new MockAPI();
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

    // Markets of one venue; lists page themselves, iterate for every item.
    for await (const market of sk.markets({ venue: "kalshi" })) {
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
  const fills = api.to("/v1/fills")[0]!;
  assert.ok(params(fills).get("from")!.startsWith("2026-11-02T00:00:00"), "the fills window is the docs' dated one");
  assert.ok(params(fills).get("to")!.startsWith("2026-11-03T00:00:00"));
  const price = golden<{ data: Array<{ price: number }> }>("fills").data[0]!.price;
  assert.ok(printed.some((args) => args.includes(price)), "the fill line prints a field that exists");
});
