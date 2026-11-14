# skewtape

Prediction-market data from every venue Skewtape serves, in one schema: markets, fills, candles, fees and resolutions, with matched events that link the same question across venues. This is the TypeScript client for the [Skewtape API](https://docs.skewtape.com), for Node 20 and later.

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
```

The quickstart above is run against a mock API by the package's tests, so it stays current.

- Every list (`markets`, `events`, `pairs`, `fills`, `candles`, `resolutions`, `fees`) returns a `Paginated`: `for await` for every item across pages, `.pages()` for the pages, `.first()` for the first item, `.toArray()` for all of them. Nothing is fetched until you iterate. `markets({ resolved })` filters on the client, so every page is still fetched: pass a venue or market ids with it.
- A `429 rate_limited` is retried with the server's `Retry-After` (three times by default, `maxRetries`). A `429 quota_exceeded` throws `QuotaExceededError` at once, with `resetsAt` and `upgradeUrl`. A request past `timeout` (30 seconds by default) throws a `SkewtapeError`. Any other error throws a `SkewtapeError` subclass (`AuthenticationError`, `ForbiddenPlanError` with `.plan`, `BlockedError` with `.blockReasonCode`, `NotFoundError`, `RateLimitError`, `QuotaExceededError`, `ServerError`), carrying the API's `code`, `message`, `docsUrl` and `requestId`.
- `sk.download(url, dest, { sha256 })` fetches a bundle file, resuming a partial download and checking its sha256; `sk.download.verify(folder)` checks a bundle folder against its `CHECKSUMS.sha256`.
- Withheld fields read `null` with `blocked` true and `block_reason_code` on the row: see [Data rights and geoblocking](https://docs.skewtape.com/rights).
- The response types are the API's (`Market`, `MatchedEvent`, `Fill`, ...), exported from the package, generated from the public OpenAPI document into `src/generated/schema.d.ts` and never edited by hand. The version's major and minor follow the API's version.
