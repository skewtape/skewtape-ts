<!-- Rendered from tape's sdk/agents/AGENTS.md.tmpl by scripts/sdk-agents.py. Do not edit: change the template in tape. -->

# AGENTS.md: skewtape (TypeScript)

For a coding agent working in this repository, or with the `skewtape` package in another one. Skewtape serves prediction-market history from every venue it covers in one schema: markets, fills, candles, fees and resolutions, and matched events that link the same question across venues. This package is the TypeScript client of its API ([docs.skewtape.com](https://docs.skewtape.com)).

## Install

```bash
npm install skewtape
```

Node 20 or later, by `import` or by `require`: the package holds an ESM build and a CommonJS build, each with its types; use one of the two in a program. The one dependency is openapi-fetch.

## Authenticate

Every call sends the key in the `X-API-Key` header. The client reads it from `SKEWTAPE_API_KEY`, or takes it as an argument. Keys start with `st_live_` and come from the dashboard ([docs.skewtape.com/keys](https://docs.skewtape.com/keys)). Never commit a key, print it or put it in a URL.

```bash
export SKEWTAPE_API_KEY=st_live_...
```

```ts
import { Skewtape, selectFeeRow, takerFeeRaw } from "skewtape";

const sk = new Skewtape(); // the key from SKEWTAPE_API_KEY, or new Skewtape({ apiKey })
```

## The five most common calls

The examples use a dated window, 2 to 3 November 2026: keep examples static and dated, never live.

1. **Matched events**: the same question across venues, with a confidence and whether every member resolves the same way. One by id with `get`.

```ts
for await (const event of sk.events({ minConfidence: 0.9, resolutionEqual: true })) {
  console.log(event.event_id, event.members.map((m) => m.venue));
}
const event = await sk.events.get("st_evt_00412");
```

2. **Markets** of one venue, with their outcomes, status and `fee_category`. `limit` is the most items a list returns, and up to 1,000 is one call. Without it a list is every item, a page a call, each against the plan's monthly calls, so pass a limit unless you need them all: this reads five markets in one call.

```ts
for await (const market of sk.markets({ venue: "polymarket", limit: 5 })) {
  console.log(market.market_id, market.status, market.fee_category);
}
```

3. **Fills** of a matched event (or of a venue and market) over a window, maker legs by default. Sizes and notionals are exact integers in raw units: divide by `10 ** decimals`. Fills are on the Builder and Pro plans.

```ts
const since = new Date("2026-11-02T00:00:00Z");
const until = new Date("2026-11-03T00:00:00Z");
for await (const fill of sk.fills({ eventId: "st_evt_00412", since, until })) {
  console.log(fill.venue, fill.ts, fill.price, fill.size_raw, fill.decimals);
}
```

4. **Candles** of one size (1m, 1h or 1d) over the same window. Builder and Pro read every venue at every size; Free and History read Polymarket `1d` candles only, so this `1h` read is `403 forbidden_plan` there.

```ts
for await (const candle of sk.candles({ res: "1h", eventId: "st_evt_00412", since, until })) {
  console.log(candle.ts, candle.open, candle.close, candle.volume);
}
```

5. **Fee schedules**, to net fees out of a fill: the row in force for a market's `fee_category` at the fill's time, and the fee it gives.

```ts
const rows = await sk.fees({ venue: "polymarket" }).toArray();
const row = selectFeeRow(rows, "polymarket", "sports", since);
if (row) console.log(row.category, takerFeeRaw(row, 100_000_000n, 40_000_000n, 6));
```

Every list pages itself: iterate for the items, `.pages()` for the pages, `.first()` for the first item (one call), `.toArray()` for all of them. Nothing is fetched until you iterate. `limit` caps the items a list returns; `pageSize` (1 to 1,000, 100 by default) sets how many one call asks for, and changes the number of calls, never the items. Until 0.1.12 `limit` was the page size and a list always ran to its end.

## More

- `sk.venues()`: the venues and their flags. `sk.resolutions({ venue, marketId })`: how and when each market resolved, of up to 100 markets at a time. `sk.pairs(...)`: matched events with exactly two active members.
- `sk.quote(eventId, { outcome, side, size })`: the best venue, or a split across venues, for a size of one outcome of a matched event once each venue's taker fee is counted. One metered call reads the quote context; the books are read from each venue by a client that never carries the key. It places nothing.
- `sk.stream({ topics, venues, markets, resumeFrom })`: the live feed (Builder and Pro) as an iterator that reconnects by itself, resuming from the last seq it gave, and drops a trade it already gave, by `(venue, tx_hash, log_index)`. On Node 20 pass a `WebSocket` (the ws package's).
- `sk.backtest(trades)`: fee-aware P&L for trades you supply, over the recorded history. It is arithmetic on history: it forecasts nothing, suggests no trade and optimises nothing. A trade no fee row covers is refused: give its `fee_category` on the trade, or pass `onMissingFee: "zero"` to count its fee as zero with a warning.
- `sk.download(url, dest)` and `sk.download.verify(folder)`: bundle files, resumed and checked against their sha256.
- `sk.kalshi()`: an optional read-only client of Kalshi's own API, under your own Kalshi membership. It is not how skewtape delivers data, and Kalshi data is not available from skewtape at the moment.
- `route({ venue, ... })` (also `sk.route`): an unsigned order for Polymarket or Hyperliquid with your own builder code or fee. It never signs, never sends and never takes a private key; you sign and send it. `geoblock.polymarket()` asks Polymarket whether it takes orders from this machine's location: one indication, not a licence.

## Errors and limits

A `429 rate_limited`, and a `503` to a read (the database out of reach for a moment, the key neither accepted nor refused), are retried after the server's `Retry-After`; a `429 lookup_rate_limited` (too many invalid keys from the address) is not, and throws `AuthenticationError`: fix the key. Every other error throws a `SkewtapeError` subclass with the API's `code`, `message`, `docsUrl` and `requestId`: `ForbiddenPlanError` names the plan a route needs, `QuotaExceededError` says when the monthly quota resets. Quote the `requestId` to support.

## Generated code

`src/generated/schema.d.ts` is generated from Skewtape's public OpenAPI document by pinned generators, in the tape repository, and replaced whole on every release. Never edit it: a change there is lost and fails the release's check. Hand-written code lives beside it (`src/client.ts`, `quote.ts`, `quote-math.ts`, `route.ts`, `route-hyperliquid.ts`, `geoblock.ts`, `backtest.ts`, `fees.ts`, `exact.ts`, `kalshi.ts`, `download.ts`, `errors.ts`); a change the API needs goes to the API first. This file is rendered from a template in tape too.

## Rules

- **No custody.** Skewtape never holds funds, wallets, keys to them or orders. This package reads data and builds unsigned orders (`route`): it has no call that places an order, moves funds or signs a transaction. `sk.kalshi()` signs read requests with your own Kalshi key, which stays on your machine. Do not add code that sends funds or orders through Skewtape.
- **Static, dated examples.** Examples and docs use dated windows and recorded data, never live prices.
- **Copy.** Say "matched event" (a pair is a matched event with exactly two active members).

## Tests

```bash
npm ci --ignore-scripts && npm test
```

The tests run against a mock API and recorded data in `testdata/` and `conformance/`; they make no network call. The code blocks of this file are among them.
