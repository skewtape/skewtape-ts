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

export function golden<T = Record<string, unknown>>(name: string): T {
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
  /** Pages by path: each page's _cursor is the cursor that selects it (undefined for the first). */
  pages: Record<string, Array<Record<string, unknown> & { _cursor?: string }>> = {};
  errors: Record<string, [number, unknown]> = {};
  files: Record<string, Uint8Array> = {};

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
    const err = this.errors[path];
    if (err) return json(err[0], err[1], { "X-Request-Id": "req_err" });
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
