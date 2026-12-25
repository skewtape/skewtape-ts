/**
 * AGENTS.md's code blocks run, in order, against the mock API: they are
 * joined into one module, its import of "skewtape" pointed at this package's
 * source, and imported with the global fetch replaced by the mock's. A call
 * or a field that does not exist fails here (E17-T2: an agent with only the
 * repository completes the five calls).
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { MockAPI } from "./mock.js";

const PACKAGE = join(fileURLToPath(import.meta.url), "..", "..");
const SPORTS_ROW = {
  category: "sports",
  effective_from: "2026-10-28T00:00:00Z",
  effective_to: null,
  formula: "quadratic",
  maker_rebate_params: { rebate_share_micros: 150000 },
  min_fee_micros: null,
  rounding: "down",
  schema_version: "1.0.0",
  source_url: "https://docs.polymarket.com/trading/fees",
  taker_params: { rate_micros: 50000, round_step_micros: 10 },
  venue: "polymarket",
};

test("AGENTS.md runs against the mock", async () => {
  const text = readFileSync(join(PACKAGE, "AGENTS.md"), "utf8");
  assert.ok(text.startsWith("<!-- Rendered from tape's sdk/agents/AGENTS.md.tmpl"));
  assert.ok(text.includes("st_live_") && !text.includes("sk_live_"));
  for (const heading of ["## Install", "## Authenticate", "## The five most common calls", "## Generated code", "## Rules", "**No custody.**"]) assert.ok(text.includes(heading), heading);
  const blocks = [...text.matchAll(/```ts\n([\s\S]*?)\n```/g)].map((m) => m[1]!);
  assert.equal(blocks.length, 6, "the client, then the five calls");
  const source = pathToFileURL(join(PACKAGE, "src", "index.ts")).href;
  const module = blocks.join("\n").replace(/from "skewtape";/g, `from ${JSON.stringify(source)};`);
  const api = new MockAPI();
  api.pages["/v1/fees"] = [{ data: [SPORTS_ROW], next_cursor: null }];
  const dir = mkdtempSync(join(tmpdir(), "skewtape-agents-"));
  // .mts: an ES module wherever it sits, top-level await included.
  const file = join(dir, "agents.mts");
  writeFileSync(file, `${module}\nexport {};\n`);
  const savedFetch = globalThis.fetch;
  const savedKey = process.env.SKEWTAPE_API_KEY;
  const savedLog = console.log;
  const printed: string[] = [];
  globalThis.fetch = api.fetch;
  process.env.SKEWTAPE_API_KEY = "st_test_key";
  console.log = (...args: unknown[]) => {
    printed.push(args.map(String).join(" "));
  };
  try {
    await import(pathToFileURL(file).href);
  } finally {
    globalThis.fetch = savedFetch;
    console.log = savedLog;
    if (savedKey === undefined) delete process.env.SKEWTAPE_API_KEY;
    else process.env.SKEWTAPE_API_KEY = savedKey;
    rmSync(dir, { recursive: true, force: true });
  }
  const paths = api.requests.map((r) => new URL(r.url).pathname);
  for (const path of ["/v1/matched_events", "/v1/matched_events/st_evt_00412", "/v1/markets", "/v1/fills", "/v1/candles", "/v1/fees"]) assert.ok(paths.includes(path), path);
  assert.deepEqual(api.to("/v1/markets").map((r) => new URL(r.url).searchParams.get("limit")), ["5"], "the markets example is one call, for five");
  assert.ok(printed.includes("sports 1200000"), "the fee example prints the row and its fee: 0.05 x 100 x 0.40 x 0.60 = 1.2");
});
