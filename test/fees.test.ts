import assert from "node:assert/strict";
import { test } from "node:test";

import { FeeError, makerFeeRaw, selectFeeRow, takerFeeRaw } from "../src/index.js";
import { conformance } from "./mock.js";

type Case = {
  name: string;
  formula: string;
  rounding: string;
  taker_params: Record<string, number>;
  maker_rebate_params?: Record<string, number>;
  min_fee_micros?: number | null;
  decimals: number;
  size_raw: number;
  notional_raw: number;
  want_fee_raw: number;
  leg?: string;
  builder_zero?: boolean;
  rate_micros?: number | null;
  fee_raw?: number;
};

function row(c: Case): Record<string, unknown> {
  return {
    venue: "conformance",
    category: "*",
    effective_from: "2026-01-01T00:00:00Z",
    formula: c.formula,
    rounding: c.rounding,
    taker_params: c.taker_params,
    maker_rebate_params: c.maker_rebate_params ?? {},
    min_fee_micros: c.min_fee_micros ?? null,
  };
}

test("every fee vector of conformance/fees.json", () => {
  const doc = conformance<{ vectors: Case[] }>("fees");
  assert.ok(doc.vectors.length >= 20);
  for (const c of doc.vectors) {
    const fn = c.leg === "maker" ? makerFeeRaw : takerFeeRaw;
    assert.equal(fn(row(c), BigInt(c.size_raw), BigInt(c.notional_raw), c.decimals || 6), BigInt(c.want_fee_raw), c.name);
  }
});

test("every recorded fill of conformance/fees.json", () => {
  const real = conformance<{ real_fills: Case[] }>("fees").real_fills.filter((r) => r.builder_zero);
  assert.ok(real.length >= 10);
  for (const r of real) {
    if (r.rate_micros === null) continue;
    const got = takerFeeRaw(row(r), BigInt(r.size_raw), BigInt(r.notional_raw), r.decimals);
    assert.equal(got, BigInt(r.want_fee_raw), r.name);
    assert.equal(got, BigInt(r.fee_raw!), r.name);
  }
});

test("selectFeeRow: by category and time, the * row as the fallback", () => {
  const rows = [
    { venue: "polymarket", category: "nfl_ncaaf", effective_from: "2026-10-01T00:00:00Z", effective_to: "2026-11-01T00:00:00Z", formula: "quadratic", rounding: "down", taker_params: { rate_micros: 30000 }, maker_rebate_params: {} },
    { venue: "polymarket", category: "*", effective_from: "2026-09-01T00:00:00Z", formula: "zero", rounding: "none", taker_params: {}, maker_rebate_params: {} },
    { venue: "polymarket", category: "*", effective_from: "2026-10-15T00:00:00Z", formula: "flat_bps", rounding: "nearest", taker_params: { bps: 10 }, maker_rebate_params: {} },
  ];
  assert.equal(selectFeeRow(rows, "polymarket", "nfl_ncaaf", "2026-10-20T00:00:00Z")!.category, "nfl_ncaaf");
  const after = selectFeeRow(rows, "polymarket", "nfl_ncaaf", new Date("2026-11-01T00:00:00Z"))!;
  assert.equal(after.category, "*");
  assert.equal(after.formula, "flat_bps", "effective_to is exclusive; the latest * row in force");
  assert.equal(selectFeeRow(rows, "polymarket", null, "2026-09-02T00:00:00Z")!.formula, "zero");
  assert.equal(selectFeeRow(rows, "kalshi", "quadratic:1", "2026-10-20T00:00:00Z"), undefined);
  assert.equal(selectFeeRow(rows, "polymarket", "nfl_ncaaf", "2026-08-01T00:00:00Z"), undefined);
});

test("selectFeeRow: joined names", () => {
  const row = (category: string, rate: number, start: string, end: string | null = null, share = 250000) => ({
    venue: "polymarket", category, effective_from: start, effective_to: end, formula: "quadratic", rounding: "down",
    taker_params: { rate_micros: rate, round_step_micros: 10 }, maker_rebate_params: { rebate_share_micros: share },
  });
  const rows = [
    row("a", 40000, "2026-10-01T00:00:00Z"), row("b", 40000, "2026-10-05T00:00:00Z", "2026-11-01T00:00:00Z"), row("c", 50000, "2026-10-01T00:00:00Z"),
    row("d", 40000, "2026-10-01T00:00:00Z", null, 200000), { ...row("*", 0, "2026-09-01T00:00:00Z"), formula: "zero", taker_params: {} },
    ...["a", "b", "*"].map((name) => ({ ...row(name, 70000, "2026-10-01T00:00:00Z"), venue: "other" })),
  ];
  const at = "2026-10-20T00:00:00Z";
  const got = selectFeeRow(rows, "polymarket", "a|b", at)!;
  assert.equal(got.category, "a|b");
  assert.equal(got.takerParams.rate_micros, 40000n);
  const micros = (s: string) => BigInt(Date.parse(s)) * 1000n;
  assert.equal(got.effectiveFrom, micros("2026-10-05T00:00:00Z"));
  assert.equal(got.effectiveTo, micros("2026-11-01T00:00:00Z"));
  const swapped = selectFeeRow(rows, "polymarket", "b|a", at)!;
  assert.deepEqual([swapped.effectiveFrom, swapped.effectiveTo], [got.effectiveFrom, got.effectiveTo]);
  assert.equal(selectFeeRow(rows, "polymarket", "a|b", "2026-10-02T00:00:00Z"), undefined, "before b starts");
  assert.equal(selectFeeRow(rows, "polymarket", "a|b", "2026-11-01T00:00:00Z"), undefined, "b ended");
  assert.equal(selectFeeRow(rows, "polymarket", "a|c", at), undefined, "another rate");
  assert.equal(selectFeeRow(rows, "polymarket", "a|d", at), undefined, "another rebate share");
  assert.equal(selectFeeRow(rows, "polymarket", "a|none", at), undefined, "a name with no row");
  assert.equal(selectFeeRow(rows, "other", "a|b", at)!.category, "*", "joined names are Polymarket's: another venue's key has no row of its name");
});

test("fee errors", () => {
  const r = { venue: "v", category: "*", effective_from: "2026-01-01T00:00:00Z", formula: "quadratic", rounding: "down", taker_params: { rate_micros: 70000 }, maker_rebate_params: {} };
  assert.throws(() => takerFeeRaw(r, 0n, 0n, 6), FeeError);
  assert.throws(() => takerFeeRaw(r, 10n, 11n, 6), FeeError);
  assert.throws(() => takerFeeRaw({ ...r, formula: "cubic" }, 10n, 5n, 6), FeeError);
  assert.throws(() => takerFeeRaw({ ...r, rounding: "sideways" }, 10n, 5n, 6), FeeError);
  assert.throws(() => takerFeeRaw({ ...r, taker_params: {} }, 10n, 5n, 6), FeeError);
  assert.throws(() => takerFeeRaw({ ...r, rounding: "none" }, 3n, 1n, 6), FeeError);
  assert.throws(() => takerFeeRaw({ ...r, taker_params: { rate_micros: 70000, round_step_micros: 3 } }, 10n, 5n, 4), FeeError);
  assert.throws(() => takerFeeRaw({ ...r, formula: "min_price", taker_params: {} }, 10n, 5n, 6), /min_price needs rate_micros/);
  assert.throws(() => takerFeeRaw({ ...r, formula: "min_price", taker_params: { rate_micros: -1 } }, 10n, 5n, 6), /rate_micros must be >= 0/);
  assert.throws(() => takerFeeRaw({ ...r, formula: "notional_quadratic", taker_params: {} }, 10n, 5n, 6), /notional_quadratic needs rate_micros/);
  assert.throws(() => takerFeeRaw({ ...r, formula: "notional_quadratic", taker_params: { rate_micros: -1 } }, 10n, 5n, 6), /rate_micros must be >= 0/);
  assert.throws(() => takerFeeRaw({ ...r, formula: "cent_bucket_bps", taker_params: {} }, 10n, 5n, 6), /cent_bucket_bps needs peak_bps/);
  assert.throws(() => takerFeeRaw({ ...r, formula: "cent_bucket_bps", taker_params: { peak_bps: -1 } }, 10n, 5n, 6), /peak_bps must be >= 0/);
  assert.equal(makerFeeRaw(r, 10_000_000n, 5_000_000n, 6), 0n, "no maker rate: no maker fee");
});
