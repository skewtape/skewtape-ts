import assert from "node:assert/strict";
import { test } from "node:test";

import { BacktestError, ConfigurationError, Rat, Skewtape, backtestToJSON, fractionStr, roundHalfUp, runBacktest, type Trade } from "../src/index.js";
import { conformance, golden, MockAPI, params } from "./mock.js";

type Inputs = {
  trades: Trade[];
  as_of: string;
  fees: Array<Record<string, unknown>>;
  markets?: Array<Record<string, unknown>>;
  resolutions?: Array<Record<string, unknown>>;
  fills?: Array<Record<string, unknown>>;
  candles?: Array<Record<string, unknown>>;
  options?: { prefer?: "fills" | "candles"; void_payout?: string; on_missing_fee?: "error" | "zero" };
};
type Vector = { name: string; inputs: Inputs; want?: Record<string, unknown> & { trades: Array<{ fee_raw: number }> }; want_error?: string; real_fill_fees?: number[] };

function run(inputs: Inputs) {
  const o = inputs.options ?? {};
  return runBacktest(inputs.trades, {
    asOf: inputs.as_of,
    fees: inputs.fees,
    markets: inputs.markets ?? [],
    resolutions: inputs.resolutions ?? [],
    fills: inputs.fills ?? [],
    candles: inputs.candles ?? [],
    ...(o.prefer ? { prefer: o.prefer } : {}),
    ...(o.void_payout !== undefined ? { voidPayout: o.void_payout } : {}),
    ...(o.on_missing_fee ? { onMissingFee: o.on_missing_fee } : {}),
  });
}

const vectors = conformance<{ vectors: Vector[] }>("backtest").vectors;

for (const v of vectors) {
  test(`backtest conformance: ${v.name}`, () => {
    if (v.want_error) {
      assert.throws(() => run(v.inputs), (err: unknown) => {
        assert.ok(err instanceof BacktestError, String(err));
        assert.equal(err.code, v.want_error);
        return true;
      });
      return;
    }
    const got = backtestToJSON(run(v.inputs)) as { warnings: Array<{ message?: string }> };
    for (const w of got.warnings) {
      assert.ok(w.message, "every warning has a sentence");
      delete w.message;
    }
    assert.deepEqual(got, v.want);
  });
}

test("the vectors cover what the task asks, and the replayed fees are the ones on chain", () => {
  const names = new Set(vectors.map((v) => v.name));
  for (const n of ["golden_kalshi_resolved_yes", "polymarket_real_fills_replay", "history_prices_prefer_fills", "maker_fees", "void_payout"]) assert.ok(names.has(n), n);
  const replay = vectors.find((v) => v.name === "polymarket_real_fills_replay")!;
  assert.deepEqual(replay.want!.trades.map((t) => t.fee_raw), replay.real_fill_fees);
});

test("exact numbers print as the Python SDK prints them", () => {
  assert.equal(fractionStr(new Rat(58n, 100n)), "0.58");
  assert.equal(fractionStr(new Rat(-3n)), "-3");
  assert.equal(fractionStr(new Rat(1n, 3n)), "1/3");
  assert.equal(fractionStr(new Rat(3500000n, 5072464n)), "218750/317029");
  assert.equal(fractionStr(new Rat(1n, 8n)), "0.125");
  assert.equal(fractionStr(new Rat(-1n, 40n)), "-0.025");
  assert.equal(roundHalfUp(new Rat(5n, 2n)), 3n);
  assert.equal(roundHalfUp(new Rat(-5n, 2n)), -2n);
  assert.equal(roundHalfUp(new Rat(7n, 3n)), 2n);
  const result = runBacktest([{ venue: "kalshi", market_id: "M", token_id: "yes", side: "buy", ts: "2026-11-02T00:00:00Z", size: 3, price: 0.1, decimals: 8 }], {
    asOf: "2026-11-03T00:00:00Z",
    fees: [{ venue: "kalshi", category: "*", effective_from: "2026-01-01T00:00:00Z", formula: "zero", rounding: "none", taker_params: {}, maker_rebate_params: {} }],
  });
  assert.equal(result.trades[0]!.notional_raw, 30_000_000n);
  assert.equal(result.trades[0]!.price, "0.1");
});

test("options and trades are checked", () => {
  const v = vectors.find((x) => x.name === "golden_kalshi_resolved_yes")!.inputs;
  for (const options of [{ prefer: "candles_only" }, { on_missing_fee: "guess" }, { void_payout: "1.5" }]) {
    assert.throws(() => run({ ...v, options: options as Inputs["options"] }), BacktestError);
  }
  assert.throws(() => run({ ...v, trades: [{ ...v.trades[0]!, leverage: 3 } as unknown as Trade] }), /unknown fields/);
  const { token_id: _drop, ...noToken } = v.trades[0]!;
  void _drop;
  assert.throws(() => run({ ...v, trades: [noToken as Trade] }), /needs/);
});

// ---- sk.backtest against the mock API ------------------------------------------

// The backtest's Kalshi paths, on a made-up market: the docs' sample market
// (sdk/testdata/markets.json, a Limitless one) and its resolution, made Kalshi
// under the Kalshi client fixtures' made-up ticker.
const KX = "KXSAMPLE-26NOV05-A";
const KALSHI_ROW = {
  category: "quadratic:1",
  effective_from: "2026-07-07T00:00:00Z",
  effective_to: null,
  formula: "quadratic",
  maker_rebate_params: {},
  min_fee_micros: null,
  rounding: "up",
  schema_version: "1.0.0",
  source_url: "https://kalshi.com/docs/kalshi-fee-schedule.pdf",
  taker_params: { rate_micros: 70000, round_step_micros: 1 },
  venue: "kalshi",
};

function kalshiMarket(): Record<string, unknown> {
  const base = golden<{ data: Array<Record<string, unknown>> }>("markets").data[0]!;
  return { ...base, venue: "kalshi", market_id: KX, fee_category: "quadratic:1", source_kind: "venue_api", outcomes: [{ label: "Yes", token_id: "yes" }, { label: "Yes", token_id: "no" }] };
}

function kalshiResolution(): Record<string, unknown> {
  const base = golden<{ data: Array<Record<string, unknown>> }>("resolutions").data[0]!;
  return { ...base, venue: "kalshi", market_id: KX, outcome: "yes", source_kind: "venue_api" };
}

function kalshiFill(ts: string, sizeRaw: number, notionalRaw: number, id: string): Record<string, unknown> {
  const base = golden<{ data: Array<Record<string, unknown>> }>("fills").data[0]!;
  return { ...base, venue: "kalshi", market_id: KX, token_id: "yes", ts, size_raw: sizeRaw, notional_raw: notionalRaw, decimals: 8, price: notionalRaw / sizeRaw, tx_hash: id, log_index: 0, block_number: null, fee_raw: null, contract_version: "v1" };
}

function serve(api: MockAPI): void {
  const market = kalshiMarket();
  const resolution = kalshiResolution();
  api.pages["/v1/fees"] = [{ data: [KALSHI_ROW], next_cursor: null }];
  api.pages["/v1/markets"] = [{ data: [market], next_cursor: null }];
  api.pages["/v1/resolutions"] = [{ data: [resolution, { ...resolution, market_id: "KXOTHER-1" }], next_cursor: null }];
  api.pages["/v1/fills"] = [{ data: [kalshiFill("2026-11-02T09:30:00Z", 2_000_000_000, 900_000_000, "t1"), kalshiFill("2026-11-02T14:30:00Z", 1_000_000_000, 480_000_000, "t2")], next_cursor: null }];
}

function client(api: MockAPI): Skewtape {
  return new Skewtape({ apiKey: "st_test_key", fetch: api.fetch, sleep: async () => undefined });
}

test("sk.backtest reads what it needs and runs the arithmetic", async () => {
  const api = new MockAPI();
  serve(api);
  const result = await client(api).backtest(
    [
      { venue: "kalshi", market_id: KX, token_id: "yes", side: "buy", ts: "2026-11-02T10:00:00Z", size: "10" },
      { venue: "kalshi", market_id: KX, token_id: "yes", side: "sell", ts: new Date("2026-11-02T15:00:00Z"), size: "4", price: "0.5" },
    ],
    { asOf: new Date("2026-11-04T00:00:00Z") },
  );
  assert.equal(api.to("/v1/fees").length, 1);
  assert.equal(params(api.to("/v1/fees")[0]!).get("venue"), "kalshi");
  assert.deepEqual(params(api.to("/v1/markets")[0]!).getAll("market_id"), [KX]);
  const res = params(api.to("/v1/resolutions")[0]!);
  assert.deepEqual(res.getAll("market_id"), [KX], "its markets' resolutions only");
  assert.equal(res.get("limit"), "1000");
  assert.equal(res.get("created_since"), null);
  const windows = api.to("/v1/fills").map((r) => [params(r).get("from")!.slice(0, 19), params(r).get("to")!.slice(0, 23)]);
  assert.deepEqual(windows, [["2026-11-01T10:00:00", "2026-11-02T10:00:00.001"]], "a day up to the priceless trade, its own time in; resolved by asOf: no mark read");
  const [t0, t1] = result.trades;
  assert.equal(t0!.price_source, "fill");
  assert.equal(t0!.price, "0.45");
  assert.equal(t0!.decimals, 8);
  assert.equal(t0!.fee_raw, 17_325_000n);
  assert.equal(t1!.price_source, "given");
  assert.equal(t1!.fee_raw, 7_000_000n);
  const pos = result.positions[0]!;
  assert.equal(pos.status, "resolved");
  assert.equal(pos.outcome, "yes");
  assert.equal(pos.value_raw, 600_000_000n);
  assert.ok(result.totals.complete);
  assert.equal(result.totals.pnl_raw, 600_000_000n - 450_000_000n - 17_325_000n + 200_000_000n - 7_000_000n);
});

test("sk.backtest takes what it is given and asks nothing", async () => {
  const api = new MockAPI();
  const v = vectors.find((x) => x.name === "golden_kalshi_resolved_yes")!.inputs;
  const result = await client(api).backtest(v.trades, { asOf: v.as_of, fees: v.fees, markets: v.markets!, resolutions: v.resolutions!, history: "none" });
  assert.equal(api.requests.length, 0);
  assert.equal(result.totals.pnl_raw, 1_805_899_000n);
});

test("sk.backtest with candles", async () => {
  const api = new MockAPI();
  serve(api);
  const candle = { ...golden<{ data: Array<Record<string, unknown>> }>("candles").data[0]!, venue: "kalshi", market_id: KX, token_id: "yes", ts: "2026-11-02T08:00:00Z", close: 0.4, decimals: 8 };
  api.pages["/v1/candles"] = [{ data: [candle], next_cursor: null }];
  const result = await client(api).backtest([{ venue: "kalshi", market_id: KX, token_id: "yes", side: "buy", ts: "2026-11-02T10:00:00Z", size: "1" }], { asOf: "2026-11-04T00:00:00Z", history: "candles", candleRes: "1h" });
  assert.ok(api.to("/v1/candles").length > 0 && api.to("/v1/candles").every((r) => params(r).get("res") === "1h"));
  assert.equal(api.to("/v1/fills").length, 0);
  assert.equal(result.trades[0]!.price_source, "candle");
  assert.equal(result.trades[0]!.price, "0.4");
});

test("sk.backtest refuses bad options and names a trade it cannot price", async () => {
  const api = new MockAPI();
  const sk = client(api);
  await assert.rejects(sk.backtest([], { history: "orderbook" as "fills" }), ConfigurationError);
  await assert.rejects(sk.backtest([], { candleRes: "5m" as "1m" }), ConfigurationError);
  serve(api);
  api.pages["/v1/fills"] = [{ data: [], next_cursor: null }];
  await assert.rejects(sk.backtest([{ venue: "kalshi", market_id: KX, token_id: "yes", side: "buy", ts: "2026-11-02T10:00:00Z", size: "1" }], { asOf: "2026-11-04T00:00:00Z" }), (err: unknown) => {
    assert.ok(err instanceof BacktestError);
    assert.equal(err.code, "price_missing");
    assert.match(err.message, /trade 0/);
    return true;
  });
});

/** The fees and the market as serve has them; resolutions, fills and candles filtered as the API filters them. */
function windowed(api: MockAPI): void {
  serve(api);
  for (const path of ["/v1/resolutions", "/v1/fills", "/v1/candles"]) delete api.pages[path];
  api.rows["/v1/resolutions"] = [kalshiResolution()];
}

test("sk.backtest reads a fill at the trade's own time", async () => {
  const api = new MockAPI();
  windowed(api);
  const fills = [kalshiFill("2026-11-02T09:30:00Z", 2_000_000_000, 900_000_000, "t1"), kalshiFill("2026-11-02T10:00:00Z", 1_000_000_000, 480_000_000, "t2")];
  api.rows["/v1/fills"] = fills;
  const trades: Trade[] = [{ venue: "kalshi", market_id: KX, token_id: "yes", side: "buy", ts: "2026-11-02T10:00:00Z", size: "10" }];
  const asOf = "2026-11-02T20:00:00Z"; // before the market resolved: the position is marked
  const got = await client(api).backtest(trades, { asOf });
  const market = kalshiMarket();
  const want = runBacktest(trades, { asOf, fees: [KALSHI_ROW], markets: [market], resolutions: api.rows["/v1/resolutions"]!, fills });
  assert.equal(got.trades[0]!.price, "0.48", "the fill at 10:00 itself");
  assert.deepEqual(backtestToJSON(got), backtestToJSON(want));
  assert.equal(got.positions[0]!.status, "open");
  assert.equal(got.positions[0]!.mark_price, "0.48");
});

test("sk.backtest prices with daily candles and the default lookback", async () => {
  const api = new MockAPI();
  windowed(api);
  const base = golden<{ data: Array<Record<string, unknown>> }>("candles").data[0]!;
  api.rows["/v1/candles"] = [
    { ...base, venue: "kalshi", market_id: KX, token_id: "yes", res: "1d", ts: "2026-11-01T00:00:00Z", close: 0.4, decimals: 8 },
    { ...base, venue: "kalshi", market_id: KX, token_id: "yes", res: "1d", ts: "2026-11-02T00:00:00Z", close: 0.5, decimals: 8 },
  ];
  const result = await client(api).backtest([{ venue: "kalshi", market_id: KX, token_id: "yes", side: "buy", ts: "2026-11-02T10:00:00Z", size: "1" }], {
    asOf: "2026-11-02T20:00:00Z",
    history: "candles",
    candleRes: "1d",
  });
  assert.equal(result.trades[0]!.price_source, "candle");
  assert.equal(result.trades[0]!.price, "0.4", "the day that ended at midnight, read a day early");
  assert.equal(result.positions[0]!.status, "open");
  assert.equal(result.positions[0]!.mark_price, "0.4", "the 2 Nov candle has not ended at asOf");
  assert.deepEqual(api.to("/v1/candles").map((r) => params(r).get("from")!.slice(0, 19)), ["2026-10-31T10:00:00"], "lookback plus one candle, the two windows merged");
});

test("sk.backtest settled by resolutions reads no history", async () => {
  const api = new MockAPI();
  windowed(api);
  const result = await client(api).backtest([{ venue: "kalshi", market_id: KX, token_id: "yes", side: "buy", ts: "2026-11-02T10:00:00Z", size: "10", price: "0.45" }], {
    asOf: "2026-11-04T00:00:00Z",
  });
  assert.equal(api.to("/v1/fills").length + api.to("/v1/candles").length, 0, "priced trades, a resolved market: Free and History can run it");
  assert.equal(result.positions[0]!.status, "resolved");
  assert.ok(result.totals.complete);
});

test("sk.backtest reads resolutions a hundred markets at a time", async () => {
  const api = new MockAPI();
  windowed(api);
  const ids = Array.from({ length: 101 }, (_, i) => `KXM-${String(i).padStart(3, "0")}`);
  const trades: Trade[] = ids.map((m) => ({ venue: "kalshi", market_id: m, token_id: "yes", side: "buy", ts: "2026-11-02T10:00:00Z", size: "1", price: "0.5" }));
  await client(api).backtest(trades, { asOf: "2026-11-04T00:00:00Z", history: "none", onMissingFee: "zero" });
  const reqs = api.to("/v1/resolutions");
  assert.deepEqual(reqs.map((r) => params(r).getAll("market_id").length), [100, 1]);
  assert.deepEqual(params(reqs[1]!).getAll("market_id"), ["KXM-100"]);
});

test("a withheld fee_category is named", () => {
  const market = { venue: "polymarket", market_id: "0xm", blocked: true, block_reason_code: "geo_policy", fee_category: null, outcomes: [{ label: "Yes", token_id: "y" }, { label: "No", token_id: "n" }] };
  const row = { ...KALSHI_ROW, venue: "polymarket", category: "crypto" };
  const trade: Trade = { venue: "polymarket", market_id: "0xm", token_id: "y", side: "buy", ts: "2026-11-02T10:00:00Z", size: "1", price: "0.5" };
  assert.throws(() => runBacktest([trade], { asOf: "2026-11-04T00:00:00Z", fees: [row], markets: [market] }), (err: unknown) => {
    assert.ok(err instanceof BacktestError);
    assert.equal(err.code, "fee_row_missing");
    assert.match(err.message, /withholds the fee_category of the markets of trades \[0\]/);
    return true;
  });
  const ok = runBacktest([{ ...trade, fee_category: "crypto" }], { asOf: "2026-11-04T00:00:00Z", fees: [row], markets: [market] });
  assert.equal(ok.trades[0]!.fee_category, "crypto");
});
