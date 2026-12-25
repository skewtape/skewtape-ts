# skewtape

Prediction-market data from every venue skewtape serves, in one schema: markets, fills, candles, fees and resolutions, with matched events that link the same question across venues. This is the TypeScript client for the [skewtape API](https://docs.skewtape.com), for Node 20 and later. It loads by `import { Skewtape } from "skewtape"` or by `const { Skewtape } = require("skewtape")`, each with its own types: npm installs an ESM build and a CommonJS build of the same code. A program that loads both holds two copies, so an error from one is not an `instanceof` the other's classes: load it one way in a program.

```bash
npm install skewtape
export SKEWTAPE_API_KEY=st_live_...   # a key from the dashboard, docs.skewtape.com/keys
```

```ts
import { Skewtape } from "skewtape";

const sk = new Skewtape(); // or new Skewtape({ apiKey: "st_live_..." })

for (const venue of await sk.venues()) console.log(venue.key, venue.flags);

// Matched events: the same question across venues, with a confidence and
// whether every member resolves the same way.
for await (const event of sk.events({ minConfidence: 0.9, resolutionEqual: true })) {
  console.log(event.event_id, event.question_canonical, event.members.map((m) => m.venue));
}

const event = await sk.events.get("st_evt_00412");

// Five markets of one venue, in one call. limit is the most items a list
// returns; without it a list is every item, read a page a call, each
// against your plan's monthly calls.
for await (const market of sk.markets({ venue: "polymarket", limit: 5 })) {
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
```

The quickstart above is run against a mock API by the package's tests, so it stays current.

- Every list (`markets`, `events`, `pairs`, `fills`, `candles`, `resolutions`, `fees`) returns a `Paginated`: `for await` for the items across pages, `.pages()` for the pages, `.first()` for the first item (one call), `.toArray()` for all of them. Nothing is fetched until you iterate. `limit` is the most items the list returns: `sk.markets({ limit: 2 })` is two markets in one call, and any limit up to 1,000 is one call. Without it the list is every item, a page a call, each against your plan's monthly calls. `pageSize` (1 to 1,000, 100 by default) is how many items one call asks for: it changes the number of calls, never the items. `sk.pairs({ limit })` caps the matched events it returns, and reads whole pages to find them, since its two-member filter runs in the client. `markets({ ... })` filters on the server: `status` (any of open, closed, resolved and voided), `category` (exact labels, at most 20), `venueEventId` (with `venue`), `closeAfter` and `closeBefore` (close_at at or after the one, before the other), `q` (a keyword search on the question), and `sort` (`venue` by default, `close_at`, `updated_at`, `first_seen_at`) with `order` (`asc` by default, or `desc`). `resolved: true` is `status: ["resolved"]` and `resolved: false` the three others, so it is one request per page; pass `resolved` or `status`, not both. `resolutions({ ... })` takes `resolvedAfter`, `resolvedBefore`, `sort` (`venue` or `resolved_at`) and `order`; `events` and `pairs` take `sort` (`event_id` or `published_at`) and `order`.
- A `429 rate_limited`, or a `429` with no error body as a proxy sends, is retried with the server's `Retry-After` (three times in all by default, `maxRetries`). So is a `503` to a read: the API answers it when it could not reach its database for a moment (a restart), so your key was neither accepted nor refused. After the retries it throws `ServerError` with `retryAfter`. The download link's `POST` is not sent again, since each link given is logged against your account. A `429 lookup_rate_limited` (too many invalid keys from your address) throws `AuthenticationError` at once: fix the key. A `429 quota_exceeded` throws `QuotaExceededError` at once, with `resetsAt` and `upgradeUrl`. A request past `timeout` (30 seconds by default) throws a `SkewtapeError`. Any other error throws a `SkewtapeError` subclass (`AuthenticationError`, `ForbiddenPlanError` with `.plan` and `.upgradeUrl`, `BlockedError` with `.blockReasonCode`, `NotFoundError`, `RateLimitError`, `QuotaExceededError`, `ServerError`), carrying the API's `code`, `message`, `docsUrl` and `requestId`.
- `sk.download.bundles()` lists the History snapshots and monthly deltas your account may download, and `sk.download.bundle(bundleId, folder)` fetches one whole, resuming a partial download, checking each file's sha256 and the folder's `CHECKSUMS.sha256`; `sk.download.file(bundleId, path, dest)` fetches one file. They need a key on the Builder or Pro plan (a History purchase downloads from the dashboard), and the file host never sees the key. `sk.download(url, dest, { sha256 })` fetches a link you already hold; `sk.download.verify(folder)` checks a folder.
- Withheld fields read `null` with `blocked` true and `block_reason_code` on the row: see [Data rights and geoblocking](https://docs.skewtape.com/rights).
- The API adds values to its enums over time: a fill's `side` gained `unknown`, for a venue that publishes no side. A response is not checked against the types, so a value this version's types do not name arrives as it was sent and never fails a call. Give a `switch` on such a field a `default` branch.
- The response types are the API's (`Market`, `MatchedEvent`, `Fill`, ...), exported from the package, generated from the public OpenAPI document into `src/generated/schema.d.ts` and never edited by hand. `AGENTS.md` tells a coding agent how to use the package. The version's major and minor follow the API's version.
- `sk.quote(eventId, { outcome, side, size })` is the best venue, or split across venues, for a size of one outcome of a matched event once each venue's taker fee is counted ([Quotes](https://docs.skewtape.com/quote)). It places nothing. One metered call reads the quote context (`sk.quoteContext(eventId)` alone); the books are read from each venue, from your machine, with a fetch that never carries your key. Amounts are integers in millionths (`net_micros`, `net_avg_price_micros`, ...). A venue that cannot be reached is left out and named in `skipped`, and none reachable throws `VenueUnreachableError`; members that do not resolve alike throw `RuleMismatchError` unless `allowRuleMismatch`; a venue whose fee is unknown (no fee row, or one the data policy withholds) is never compared with one whose fee is known: when a venue whose fee is known can fill some of the size, it is left out of the plan, quoted alone in `venues` before fees, and `warnings` says so (otherwise they are compared before fees, and `warnings` says the fee is not counted). Kalshi's book is Kalshi's public orderbook, read with no key (a member of a venue with no reader, such as the retired `kalshi_dflow`, is left out); any venue's reader can be replaced in `bookReaders`.

```ts
// The best venue, or split, for 100 contracts of "Yes" once each taker fee is
// counted: one metered call, then each venue's book. It places nothing.
const q = await sk.quote("st_evt_00412", { outcome: "Yes", side: "buy", size: 100 });
console.log(q.plan, q.filled_micro, q.net_avg_price_micros, q.legs.map((leg) => [leg.venue, leg.size_micro]));
for (const skip of q.skipped) console.log("left out:", skip.venue, skip.reason, skip.detail);
for (const warning of q.warnings) console.log("warning:", warning);
```

## Upgrade from 0.1.12 or earlier

0.1.13 changes what `limit` means on every list (`sk.markets`, `sk.events`, `sk.pairs`, `sk.fills`, `sk.candles`, `sk.resolutions`, `sk.fees`, and `kalshi.markets` and `kalshi.trades`): it is now the most items the list returns. Until 0.1.12 it was the size of one page and a list always ran to its end, so `sk.markets({ limit: 2 }).toArray()` read every market, two a call. If you passed `limit` to set the page size, pass `pageSize` now: `sk.fills({ ..., limit: 1000 })` returns 1,000 fills and stops, and `sk.fills({ ..., pageSize: 1000 })` returns every fill in pages of 1,000.

```bash
npm install skewtape@latest
```

## Upgrade from 0.1.11 or earlier

From a date the [changelog](https://docs.skewtape.com/changelog) gives, skewtape serves Polymarket US fills, whose `side` is `unknown`: the venue publishes no side. Every version of this package returns such a fill as it was sent. A fee formula it cannot compute is another matter: once the rows of `cent_bucket_bps` (Myriad's order book) are served, `sk.quote(...)` up to 0.1.11 throws `InvalidQuoteInputError` for a matched event with such a member, while `sk.fees()` returns the rows as they are. 0.1.12 adds `"unknown"` to the type of `Fill["side"]`, so a `switch` that checks every case at compile time needs the new case:

```bash
npm install skewtape@latest
```

## Backtest: fee-aware P&L on the record

`sk.backtest(trades)` replays trades you supply over the history skewtape records and gives their P&L before and after fees. It is arithmetic on history: it forecasts nothing, suggests no trade and optimises nothing.

```ts
// Two trades on the first market of the docs' sample event, which resolved on 3 Nov 2026. The event,
// its markets and the prices are made up for the docs: use a market and prices of your own.
const sample = await sk.events.get("st_evt_00412");
const member = sample.members[0]!;
const yes = (await sk.markets.get(member.venue, member.market_id)).outcomes[0]!.token_id;
const result = await sk.backtest(
  [
    { venue: member.venue, market_id: member.market_id, token_id: yes, side: "buy", ts: "2026-11-02T10:00:00Z", size: "100", price: "0.40" },
    { venue: member.venue, market_id: member.market_id, token_id: yes, side: "sell", ts: "2026-11-02T20:00:00Z", size: "30", price: "0.62" },
  ],
  { asOf: "2026-11-04T00:00:00Z" },
);
console.log(result.totals.pnl_raw, result.totals.pnl_before_fees_raw, result.totals.fees_raw, result.totals.decimals);
for (const position of result.positions) console.log(position.token_id, position.status, position.outcome, position.pnl_raw);
```

- **Prices.** A trade carries `price` (0 to 1) or an exact `notional_raw`, or neither: then the last fill (`history: "fills"`, the default, Builder and Pro) or candle (`history: "candles"`, `candleRes`, `1h` by default; any size on Builder and Pro, Polymarket `1d` only on Free and History) at or before its time prices it. A candle prices a time only once its bucket has ended. `lookbackSeconds` (a day by default) is how far back it looks, a candle more for candles. An open position at `asOf` is marked the same way. Trades that all carry a price, on markets resolved by `asOf`, read no fills or candles, so they run on every plan.
- **What it reads.** The fee rows of the trades' venues, their markets and those markets' resolutions (a request per 100 markets), and the history windows above. Pass any of them (`fees`, `markets`, `resolutions`, `fills`, `candles`) to read nothing for it.
- **Fees.** The schedule row in force for the market's `fee_category` at the trade's time, as on [Fees](https://docs.skewtape.com/fees); `role: "maker"` pays the maker fee where the venue charges one. A trade no row covers is refused, and the error names it. Where the data policy withholds a market's `fee_category` (the market row reads `blocked` true), give it on the trade (`fee_category`), or pass `onMissingFee: "zero"` to count the fee as zero with a warning.
- **Value.** At `asOf` (now by default), each position is worth what its market resolved to (1 a share for the outcome it resolved to, 0 for the other), or, still open, the last price on record. A market whose current word is a reversal (it resolved, then the venue's word changed) is valued as open, at the last price on record, so it needs the history read on its window. A voided market is valued only with `voidPayout`, since what a venue pays on a void is its rule. Nothing after `asOf` is read.
- **Exact.** Amounts are bigints in raw units (`totals.decimals`), prices exact fractions as strings; `backtestToJSON(result)` gives plain numbers. `runBacktest(...)` is the same arithmetic over data you pass in, with no request. `conformance/backtest.json` pins it; the Python SDK passes the same vectors, and every fee in them is checked against skewtape's own fee code. `takerFeeRaw`, `makerFeeRaw` and `selectFeeRow` are exported for fills you price yourself.

## Live feed

`sk.stream({ topics })` reads the live feed (Builder and Pro) and reconnects by itself: it resumes from the last event it gave you, so nothing is missed or given twice, waits longer after each failed connection, and drops a trade it already gave you, by `(venue, tx_hash, log_index)`. It yields the server's messages: `event`, `snapshot`, `resync`, and the errors that leave the connection running. An error reconnecting cannot fix (a bad key, a plan without the feed or the topic) throws. It uses the platform's WebSocket (browsers, Node 22 and later); on Node 20 pass one, such as the `ws` package's.

```ts
import { WebSocket } from "ws"; // Node 20 only

const stream = sk.stream({ topics: ["trades"], venues: ["limitless"], WebSocket });
for await (const msg of stream) {
  if (msg.op === "event" && msg.kind === "trade") {
    const fill = msg.payload as { market_id: string; price: number; size_raw: number };
    console.log(fill.market_id, fill.price, fill.size_raw);
  }
}
```

`stream.resumeFrom` is where the stream would resume: keep it, and pass it as `resumeFrom` to go on later from there (`stream.lastSeq` is the last event's seq only, unset before the first event). Before the first event it resumes from where the first connection started, so a quiet stream misses nothing across a deploy either. If the account resumes more often than its plan allows, the feed refuses with `replay_limited`: the stream yields that error, which says how long the wait is, then waits and subscribes again. It pings the server every heartbeat and reconnects when a connection goes silent, and if your loop falls 10,000 messages behind, it reconnects from the last seq it gave you rather than hold more. A topic your plan no longer covers is told once as an error and left out when it reconnects; the other topics go on. The key is a private field: logging the client or the stream does not show it. `stream.close()` ends it, a wait included.

## Kalshi, live and optional

Kalshi data is not available from skewtape at the moment. `sk.kalshi()` is something else: an optional live client that calls Kalshi's Trade API from your machine, under your own Kalshi membership, for a reading of the live venue. It is read only, writes nothing to disk, and never talks to a skewtape host.

```ts
const kalshi = sk.kalshi(); // public requests; with your own key: sk.kalshi({ accessKey: keyId, privateKey: pem })

// One open market, then its book, its trades and its candlesticks.
const market = await kalshi.markets({ status: "open", limit: 1 }).first();
if (market === undefined) throw new Error("no open Kalshi market");
console.log(market.ticker, market.status, market.yes_bid_dollars, market.yes_ask_dollars);

const book = await kalshi.orderbook(market.ticker, { depth: 5 });
console.log(book.best_yes_bid, book.best_no_bid);

for await (const trade of kalshi.trades({ ticker: market.ticker, since })) {
  console.log(trade.created_time, trade.taker_outcome_side, trade.yes_price_dollars, trade.count_fp);
}

const sticks = await kalshi.candlesticks(market.ticker, { period: "1h", since });
```

- `kalshi.markets({ status, seriesTicker, eventTicker, tickers })`, `kalshi.market(ticker)`, `kalshi.trades({ ticker, since, until })`, `kalshi.orderbook(ticker, { depth })` and `kalshi.candlesticks(ticker, { period, since, until })` (`1m`, `1h` or `1d`; a Kalshi `1d` stick is a New York day). The two lists take `limit` (the most items) and `pageSize` as the lists above do. `kalshi.tickers(event)` and `kalshi.marketsFor(event)` read a matched event's `kalshi` members, whose `market_id` is the Kalshi ticker.
- Prices and counts are Kalshi's own strings; every row keeps the whole JSON object in `raw`.
- Kalshi serves older trades and settled markets from its `/historical` routes, past a cutoff that moves, and this client does not call them.
- Your key goes in the options, from wherever you keep it; the client reads no environment variable. With one, every request is signed as Kalshi's docs describe (Ed25519 or RSA, through `node:crypto`) and counts against your account's rate-limit tier. Without one the calls are public requests. Kalshi's rate limits apply to them, not your skewtape plan.
- A `429` is retried with a backoff (0.5, 1 and 2 seconds); a request past `timeout` (30 seconds by default) and any other error throw `KalshiError`, a `SkewtapeError` with Kalshi's `code`, `message` and `details`.

## Routing an order with your own code

`route(...)` (also `sk.route`) builds an unsigned order and stops there: it never signs, never sends, never takes a private key, and needs no skewtape key. The builder code or fee it carries is yours; omit it and the order carries none. The package holds no skewtape code or account, and a test keeps it that way.

```ts
import { geoblock, hyperliquidApproveBuilderFee, route } from "skewtape";

// Polymarket: a V2 order to sign as EIP-712 typed data. exchange is the book's
// ("ctf", "neg_risk" or "protocol_v2"); tickSize is the book's tick.
const order = route({
  venue: "polymarket", exchange: "ctf", tokenId: "71321045679252212594626385532706912750332728571942532289631379312455583992563",
  side: "BUY", price: "0.52", size: "10", tickSize: "0.01", maker: yourAddress,
  builder: yourBuilderCode, // optional: your bytes32 code from your Polymarket profile
});
const signature = await walletClient.signTypedData(order.typedData); // viem; ethers v6: signer.signTypedData(domain, types, message)
const body = order.postBody(signature, yourClobApiKeyId); // POST /order, with your CLOB credentials

// Hyperliquid HIP-4 outcomes: an order on side 0 or 1 of an outcome (coin
// "#960" is outcome 96, side 0), signed by the key that trades (an API wallet).
const hl = route({
  venue: "hyperliquid", outcome: 96, side: 0, isBuy: false, price: "0.55", size: "20",
  builder: yourBuilderAddress, builderFee: 10, // optional, yours: 10 is 1 basis point
});
const hlSignature = await apiWallet.signTypedData(hl.typedData);
// fetch(hl.exchangeUrl, { method: "POST", body: JSON.stringify(hl.postBody(hlSignature)) })

// Once per builder, the user's main wallet approves your maximum fee.
const approval = hyperliquidApproveBuilderFee({ builder: yourBuilderAddress, maxFeeRate: "0.01%", signatureChainId: 42161 });
// A browser wallet signs approval.typedDataJson() (eth_signTypedData_v4); a viem key signs approval.digest.

const where = await geoblock.polymarket(); // "allowed", "blocked" or "unknown"
```

- **Polymarket:** the order is the V2 `Order` (salt, maker, signer, tokenId, makerAmount, takerAmount, side, signatureType, timestamp, metadata, builder), on the exchange's EIP-712 domain: "Polymarket CTF Exchange", version "2" for `ctf` and `neg_risk`, "3" for a Protocol V2 book (`protocol_v2`), Polygon. Prices and sizes are decimal strings, never floats, and amounts follow Polymarket's rounding by tick size. A limit order (`GTC`, `GTD` with `expiration` in Unix seconds) and a market SELL (`FOK`, `FAK`) take `size` in shares; a market BUY takes `amount`, the USD to spend, with `price` the most you pay. `signatureType` is `EOA` (the default; `signer` is the maker), `POLY_PROXY` or `POLY_GNOSIS_SAFE` (pass `signer`). A Deposit Wallet order (`POLY_1271`) is signed through an ERC-7739 wrapper this builder does not produce. `typedDataJson()` gives the JSON `eth_signTypedData_v4` takes. Builder fee rates are set on your Polymarket profile, not in the order.
- **Hyperliquid (HIP-4 outcomes):** the order is an L1 action, signed as a "phantom agent" on the EIP-712 domain "Exchange", chain 1337, so it is signed by a key you hold (usually an API wallet your user approved), not a browser wallet on its own chain. `builder` and `builderFee` (tenths of a basis point, at most 1000) are yours, both or neither; your user first approves your maximum fee with their main wallet (`hyperliquidApproveBuilderFee`; viem refuses its type name, so a viem key signs `digest`). Prices have at most 5 significant figures and 8 decimals less `szDecimals` (pass it if you have it: the docs do not give one for outcomes); `tif` is `Gtc`, `Ioc` or `Alo`; `nonce` is now in milliseconds by default. Hyperliquid's HIP-4 page says outcome fees are zero for testing and builders earn on sell orders, its fees page that fees are charged on closing or settling: the order is the same either way.
- **Your users are your responsibility:** who may trade on which venue, from where, under which terms. `geoblock.polymarket()` asks Polymarket whether it would take orders from this machine's network location, and any failure (network, timeout, an unexpected reply) is `"unknown"`, never `"allowed"`. It is one indication, not a licence.

## Licence

MIT, copyright 2026 Blockbrainers SAS (skewtape): see [LICENSE](LICENSE).
