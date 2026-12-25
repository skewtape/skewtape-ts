/**
 * A mock API from the shared goldens in sdk/testdata (the docs pages' sample
 * responses, which tape's tests keep valid against the spec). The Python
 * tests read the same files, so both SDKs are tested on the same bytes.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The goldens: testdata/ beside the package in the SDK repository (the release
// mirrors sdk/testdata there), sdk/testdata when the package is staged in tape.
const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..");
const TESTDATA = [join(PACKAGE, "testdata"), join(PACKAGE, "..", "testdata")].find((p) => existsSync(p)) ?? join(PACKAGE, "testdata");

// The conformance vectors: conformance/ beside the package in the SDK
// repository (the release copies them there), tape's conformance/ when staged.
const CONFORMANCE = [join(PACKAGE, "conformance"), join(PACKAGE, "..", "..", "conformance")].find((p) => existsSync(p)) ?? join(PACKAGE, "conformance");

export function conformance<T = Record<string, unknown>>(name: string): T {
  return JSON.parse(readFileSync(join(CONFORMANCE, `${name}.json`), "utf8")) as T;
}

// The Kalshi client's fixtures: testdata-kalshi/ beside the package in the SDK
// repository, sdk/testdata-kalshi when staged in tape. golden("kalshi/x") reads them.
const KALSHI_TESTDATA = [join(PACKAGE, "testdata-kalshi"), join(PACKAGE, "..", "testdata-kalshi")].find((p) => existsSync(p)) ?? join(PACKAGE, "testdata-kalshi");

export function golden<T = Record<string, unknown>>(name: string): T {
  if (name.startsWith("kalshi/")) return JSON.parse(readFileSync(join(KALSHI_TESTDATA, `${name.slice("kalshi/".length)}.json`), "utf8")) as T;
  return JSON.parse(readFileSync(join(TESTDATA, `${name}.json`), "utf8")) as T;
}

export function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

const byPath: Record<string, string> = {
  "/v1/markets": "markets",
  "/v1/matched_events": "matched_events",
  "/v1/fills": "fills",
  "/v1/candles": "candles",
  "/v1/resolutions": "resolutions",
  "/v1/resolution_ledger": "resolution_ledger",
  "/v1/fees": "fees",
  "/v1/venues": "venues",
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

export class MockAPI {
  readonly requests: Request[] = [];
  rateLimitNext = 0;
  retryAfter = "2";
  /** The next calls answered 503 as the API does when it cannot reach its database: code internal, Retry-After 5 (undefined: no header; unavailableEnvelope false: a proxy's body, no envelope). */
  unavailableNext = 0;
  unavailableRetryAfter: string | undefined = "5";
  unavailableEnvelope = true;
  /** Pages by path: each page's _cursor is the cursor that selects it (undefined for the first). */
  pages: Record<string, Array<Record<string, unknown> & { _cursor?: string }>> = {};
  errors: Record<string, [number, unknown]> = {};
  files: Record<string, Uint8Array> = {};
  /** Rows by path, served filtered as the API filters them: venue, market_id (any of them), and ts in [from, to). */
  rows: Record<string, Array<Record<string, unknown>>> = {};
  /** Rows by path, served as the API pages them: limit rows from the cursor (100 without one), next_cursor the place of the next row, null on the last page; a limit outside 1 to 1,000 is refused (400). */
  paged: Record<string, Array<Record<string, unknown>>> = {};
  /** GET /v1/bundles' list; a link asked for a file of one (POST /v1/downloads/{bundle}/url) points at files[/{bundle}/{path}]. */
  bundles: Array<Record<string, unknown>> = [];
  /** The links asked for: bundle and path. */
  readonly links: Array<[string, string]> = [];

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : new Request(input, init);
    this.requests.push(request);
    const url = new URL(request.url);
    const path = url.pathname;
    const file = this.files[path];
    if (file) return this.file(request, file);
    if (this.rateLimitNext > 0) {
      this.rateLimitNext -= 1;
      return json(429, { error: { code: "rate_limited", message: "Slow down.", docs_url: "https://docs.skewtape.com/errors#rate_limited", request_id: "req_429" } }, { "Retry-After": this.retryAfter });
    }
    if (this.unavailableNext > 0) {
      this.unavailableNext -= 1;
      const headers: Record<string, string> = this.unavailableRetryAfter === undefined ? {} : { "Retry-After": this.unavailableRetryAfter };
      if (!this.unavailableEnvelope) return new Response("Service Unavailable", { status: 503, headers });
      return json(
        503,
        {
          error: {
            code: "internal",
            message: "The API key could not be checked just now, so it was neither accepted nor refused. Send the request again after the Retry-After seconds.",
            docs_url: "https://docs.skewtape.com/errors#internal",
            request_id: "req_503",
          },
        },
        headers,
      );
    }
    const err = this.errors[path];
    if (err) return json(err[0], err[1], { "X-Request-Id": "req_err" });
    if (path === "/v1/bundles" && this.bundles.length > 0) return json(200, { bundles: this.bundles, locked_bundles: [] });
    if (path.startsWith("/v1/downloads/") && path.endsWith("/url") && request.method === "POST") {
      const bundle = path.slice("/v1/downloads/".length, -"/url".length);
      const filePath = ((await request.clone().json()) as { path: string }).path;
      this.links.push([bundle, filePath]);
      return json(200, { url: `https://files.example/${bundle}/${filePath}`, expires_at: "2026-11-15T13:00:00Z" });
    }
    const paged = this.paged[path];
    if (paged) {
      const size = Number(url.searchParams.get("limit") ?? 100);
      if (!(Number.isInteger(size) && size >= 1 && size <= 1000)) {
        return json(400, { error: { code: "invalid_request", message: "limit must be between 1 and 1000.", docs_url: "https://docs.skewtape.com/errors#invalid_request", request_id: "req_400" } });
      }
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const end = start + size;
      return json(200, { data: paged.slice(start, end), next_cursor: end < paged.length ? String(end) : null });
    }
    const rows = this.rows[path];
    if (rows) {
      const q = url.searchParams;
      const ids = q.getAll("market_id");
      const from = q.get("from");
      const to = q.get("to");
      const data = rows.filter(
        (r) =>
          (!q.get("venue") || r.venue === q.get("venue")) &&
          (ids.length === 0 || ids.includes(String(r.market_id))) &&
          (!from || Date.parse(String(r.ts)) >= Date.parse(from)) &&
          (!to || Date.parse(String(r.ts)) < Date.parse(to)),
      );
      return json(200, { data, next_cursor: null });
    }
    const pages = this.pages[path];
    if (pages) {
      const cursor = url.searchParams.get("cursor") ?? undefined;
      const page = pages.find((p) => p._cursor === cursor);
      if (!page) return json(404, { error: { code: "not_found", message: "No such page.", docs_url: "", request_id: "req_404" } });
      const { _cursor, ...body } = page;
      void _cursor;
      return json(200, body);
    }
    const name = byPath[path];
    if (name) return json(200, golden(name));
    if (path.startsWith("/v1/matched_events/")) {
      const event = golden<{ event_id: string }>("matched_event");
      if (path.slice(path.lastIndexOf("/") + 1) === event.event_id) return json(200, event);
    }
    if (path.startsWith("/v1/resolution_ledger/")) {
      const entry = golden<{ event_id: string }>("resolution_ledger_event");
      if (path.slice(path.lastIndexOf("/") + 1) === entry.event_id) return json(200, entry);
    }
    if (path.startsWith("/v1/markets/")) {
      const [venue, marketId] = path.slice("/v1/markets/".length).split("/", 2);
      const markets = golden<{ data: Array<{ venue: string; market_id: string }> }>("markets").data;
      const m = markets.find((x) => x.venue === venue && x.market_id === marketId);
      if (m) return json(200, m);
    }
    return json(404, { error: { code: "not_found", message: "No such thing.", docs_url: "https://docs.skewtape.com/errors#not_found", request_id: "req_404" } });
  };

  private file(request: Request, content: Uint8Array): Response {
    const range = request.headers.get("range");
    if (range && range.startsWith("bytes=")) {
      const start = Number(range.slice("bytes=".length).replace(/-$/, ""));
      // The range starts past the end: the file host says so.
      if (start >= content.length) return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${content.length}` } });
      return new Response(body(content.slice(start)), { status: 206, headers: { "Content-Range": `bytes ${start}-${content.length - 1}/${content.length}` } });
    }
    return new Response(body(content), { status: 200, headers: { "Content-Length": String(content.length) } });
  }

  /** The requests to one path. */
  to(path: string): Request[] {
    return this.requests.filter((r) => new URL(r.url).pathname === path);
  }
}

function body(bytes: Uint8Array): ArrayBuffer {
  return new Uint8Array(bytes).buffer as ArrayBuffer;
}

export function params(request: Request): URLSearchParams {
  return new URL(request.url).searchParams;
}
