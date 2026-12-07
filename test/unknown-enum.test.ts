import assert from "node:assert/strict";
import { test } from "node:test";

import { ForbiddenPlanError, Skewtape, SkewtapeError, type Fill, type MatchedEvent } from "../src/index.js";
import { golden, MockAPI } from "./mock.js";

// The API adds values to its enums (a fill's side gained "unknown"). A client
// released before such a value returns the page whole, the value as it came:
// nothing here checks a response against the values this version names.
const LATER = "a_value_a_later_version_added";

function client(api: MockAPI): Skewtape {
  return new Skewtape({ apiKey: "st_test_key", fetch: api.fetch, sleep: async () => {} });
}

test("a fills page with a side this version does not name is returned whole", async () => {
  const api = new MockAPI();
  const rows = golden<{ data: Array<Record<string, unknown>> }>("fills").data;
  api.pages["/v1/fills"] = [{ data: [{ ...rows[0], side: LATER }, { ...rows[0], side: "unknown" }, ...rows], next_cursor: null }];
  const fills = await client(api)
    .fills({ venue: String(rows[0]!.venue), since: new Date("2026-11-01T00:00:00Z") })
    .toArray();
  assert.equal(fills.length, rows.length + 2, "the whole page, not an error");
  assert.equal(fills[0]!.side as string, LATER, "kept as it came");
  assert.equal(fills[1]!.side, "unknown");
  assert.equal(fills[2]!.side, rows[0]!.side);
});

test("the fill side's type names unknown", () => {
  const sides: Array<Fill["side"]> = ["buy", "sell", "unknown"];
  assert.deepEqual(sides, ["buy", "sell", "unknown"]);
});

test("a matched event with a status this version does not name is returned", async () => {
  const api = new MockAPI();
  const event = golden<MatchedEvent & { members: Array<Record<string, unknown>> }>("matched_event");
  const later = { ...event, status: LATER, members: [{ ...event.members[0], status: LATER }, ...event.members.slice(1)] };
  api.pages["/v1/matched_events/st_evt_00412"] = [later as unknown as Record<string, unknown>];
  const got = await client(api).events.get("st_evt_00412");
  assert.equal(got.status as string, LATER);
  assert.equal(got.members[0]!.status as string, LATER);
});

test("an error with a code this version does not name is still a SkewtapeError with its envelope", async () => {
  const api = new MockAPI();
  const forbidden = golden<{ error: Record<string, unknown> }>("error_forbidden_plan");
  api.errors["/v1/fills"] = [403, { error: { ...forbidden.error, code: LATER } }];
  await assert.rejects(
    client(api)
      .fills({ venue: "kalshi", since: new Date("2026-11-01T00:00:00Z") })
      .toArray(),
    (err: unknown) => {
      assert.ok(err instanceof SkewtapeError);
      assert.ok(!(err instanceof ForbiddenPlanError), "the code decides the class, and this one is not forbidden_plan");
      assert.equal(err.status, 403);
      assert.equal(err.code, LATER);
      return true;
    },
  );
});
