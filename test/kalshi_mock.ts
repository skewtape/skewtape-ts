/**
 * A mock of Kalshi's Trade API serving the hand-built fixtures in
 * sdk/testdata-kalshi (scripts/sdk-kalshi-fixtures.py: made-up tickers,
 * neutral text, the shapes of Kalshi's API docs). Records every request; can
 * answer a 429 (Kalshi's body, no Retry-After) for the next N calls. Never a
 * Skewtape host: the tests assert the client stays on this one. The Python
 * tests read the same files.
 */

import { golden } from "./mock.js";

export const KALSHI_PREFIX = "/trade-api/v2";

type Market = { ticker: string };
type Markets = { cursor: string; markets: Market[] };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}

export class KalshiMock {
  readonly requests: Request[] = [];
  rateLimitNext = 0;
  retryAfter: string | undefined;

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    this.requests.push(request);
    const url = new URL(request.url);
    const q = url.searchParams;
    if (this.rateLimitNext > 0) {
      this.rateLimitNext -= 1;
      return json(429, golden("kalshi/error_429"), this.retryAfter ? { "Retry-After": this.retryAfter } : {});
    }
    if (!url.pathname.startsWith(KALSHI_PREFIX + "/")) return json(404, { error: { code: "not_found", message: "no such route" } });
    const route = url.pathname.slice(KALSHI_PREFIX.length);
    if (route === "/markets") {
      const tickers = q.get("tickers");
      if (tickers) {
        const wanted = tickers.split(",");
        const rows = [...golden<Markets>("kalshi/markets_page1").markets, ...golden<Markets>("kalshi/markets_page2").markets];
        return json(200, { cursor: "", markets: rows.filter((m) => wanted.includes(m.ticker)) });
      }
      return json(200, golden(q.get("cursor") ? "kalshi/markets_page2" : "kalshi/markets_page1"));
    }
    if (route === "/markets/trades") return json(200, golden(q.get("cursor") ? "kalshi/trades_page2" : "kalshi/trades_page1"));
    const parts = route.replace(/^\/|\/$/g, "").split("/");
    if (parts[0] === "markets" && parts.length === 2) {
      const market = golden<{ market: Market }>("kalshi/market");
      if (parts[1] === market.market.ticker) return json(200, market);
      // The flat error shape of the docs' ErrorResponse schema.
      return json(404, golden("kalshi/error_404_flat"));
    }
    if (parts[0] === "markets" && parts.length === 3 && parts[2] === "orderbook") return json(200, golden("kalshi/orderbook"));
    if (parts[0] === "series" && parts.length === 5 && parts[4] === "candlesticks") {
      const sticks = golden<{ ticker: string }>("kalshi/candlesticks");
      // Any market whose series is its ticker's first segment gets the fixture's sticks under its own ticker.
      if (parts[1] === parts[3]!.split("-", 1)[0]) return json(200, { ...sticks, ticker: parts[3] });
      return json(404, { error: { code: "not_found", message: "market not found" } });
    }
    return json(404, { error: { code: "not_found", message: "no such route" } });
  };

  hosts(): Set<string> {
    return new Set(this.requests.map((r) => new URL(r.url).hostname));
  }
}
