import assert from "node:assert/strict";
import { test } from "node:test";

import { geoblock } from "../src/index.js";
import { POLYMARKET_GEOBLOCK_URL } from "../src/geoblock.js";

type Handler = (url: string, init: RequestInit | undefined) => Promise<Response>;

function fakeFetch(handler: Handler, seen: { url: string; init: RequestInit | undefined }[] = []): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
}

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("allowed and blocked are the venue's answer", async () => {
  const seen: { url: string; init: RequestInit | undefined }[] = [];
  const allowed = await geoblock.polymarket({ fetch: fakeFetch(async () => json(200, { blocked: false, ip: "203.0.113.42", country: "PT", region: "11" }), seen) });
  assert.deepEqual(allowed, { status: "allowed", allowed: true, detail: "the venue answered not blocked", country: "PT", region: "11", ip: "203.0.113.42" });
  assert.equal(seen[0]?.url, POLYMARKET_GEOBLOCK_URL);
  assert.equal(POLYMARKET_GEOBLOCK_URL, "https://polymarket.com/api/geoblock");
  assert.equal(seen[0]?.init?.method, "GET");
  assert.equal(seen[0]?.init?.redirect, "manual");
  // Nothing of Skewtape's goes with it: no key, no body.
  assert.equal(seen[0]?.init?.headers, undefined);
  assert.equal(seen[0]?.init?.body, undefined);

  const blocked = await geoblock.polymarket({ fetch: fakeFetch(async () => json(200, { blocked: true, ip: "203.0.113.42", country: "US", region: "NY" })) });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.country, "US");
});

test("unknown on any failure, never allowed", async () => {
  const handlers: Handler[] = [
    async () => {
      throw new TypeError("fetch failed");
    },
    async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    },
    async () => json(500, { blocked: false }),
    async () => new Response("forbidden", { status: 403 }),
    async () => new Response("<html>not json</html>", { status: 200 }),
    async () => json(200, { blocked: "false" }),
    async () => json(200, { country: "FR" }),
    async () => json(200, [{ blocked: false }]),
    async () => json(200, null),
    // A redirect is not followed (as in the Python SDK): Node shows the 3xx,
    // a browser an opaque redirect.
    async () => new Response(null, { status: 301, headers: { location: "https://www.polymarket.com/api/geoblock" } }),
    async () => ({ type: "opaqueredirect", status: 0, ok: false }) as Response,
  ];
  for (const handler of handlers) {
    const r = await geoblock.polymarket({ fetch: fakeFetch(handler) });
    assert.equal(r.status, "unknown", String(handler));
    assert.equal(r.allowed, false);
    assert.ok(r.detail);
  }
});

test("a timeout aborts the request and answers unknown", async () => {
  const slow = fakeFetch(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        // A real fetch holds a socket open; this fake holds the loop open the
        // same way (AbortSignal.timeout's own timer does not).
        const open = setTimeout(() => reject(new Error("the timeout never fired")), 5000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(open);
          reject(init.signal?.reason);
        });
      }),
  );
  const r = await geoblock.polymarket({ fetch: slow, timeoutMs: 20 });
  assert.equal(r.status, "unknown");
  assert.match(r.detail, /TimeoutError/);
});
