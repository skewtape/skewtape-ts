/**
 * sk.geoblock: whether a venue would accept orders from this machine's
 * network location, as the venue itself says (ARCHITECTURE 13.3).
 *
 *     const result = await geoblock.polymarket();
 *     if (result.status !== "allowed") {
 *       // do not route this user's orders to Polymarket
 *     }
 *
 * It asks the venue, not Skewtape, and answers "unknown" on any failure: a
 * network error, a timeout, an unexpected status or body. It never answers
 * "allowed" unless the venue said so. The developer is responsible for their
 * users: this is one check for the machine it runs on, not a licence, and it
 * says nothing about the venue's terms or the law where the user is.
 */

/**
 * GET https://polymarket.com/api/geoblock answers {"blocked", "ip", "country",
 * "region"} ("This endpoint is on polymarket.com, not the API servers",
 * docs.polymarket.com/api-reference/geoblock.md, read 14 Nov 2026). The page
 * lists blocked and close-only jurisdictions and does not say how close-only
 * ones answer, so "allowed" means only that the venue answered blocked false.
 */
export const POLYMARKET_GEOBLOCK_URL = "https://polymarket.com/api/geoblock";
export const GEOBLOCK_DEFAULT_TIMEOUT_MS = 5000;

export interface GeoblockResult {
  /** "allowed" (the venue answered blocked false), "blocked" (blocked true), or "unknown" (anything else; detail says why). */
  status: "allowed" | "blocked" | "unknown";
  allowed: boolean;
  detail: string;
  /** ISO 3166-1 alpha-2, as the venue gave it. */
  country?: string;
  region?: string;
  ip?: string;
}

export interface GeoblockOptions {
  /** A fetch to use (tests pass one); the global fetch by default. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

function unknown(detail: string): GeoblockResult {
  return { status: "unknown", allowed: false, detail };
}

/**
 * Ask Polymarket whether it would take orders from this machine's network
 * location. Sends nothing but the request: no Skewtape key, no order.
 */
export async function polymarketGeoblock(options: GeoblockOptions = {}): Promise<GeoblockResult> {
  const doFetch = options.fetch ?? globalThis.fetch;
  try {
    // A redirect is not followed: the answer must be polymarket.com's own,
    // as the Python SDK's httpx client follows none.
    const response = await doFetch(POLYMARKET_GEOBLOCK_URL, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? GEOBLOCK_DEFAULT_TIMEOUT_MS),
    });
    if (response.type === "opaqueredirect") return unknown("a redirect, not followed");
    if (response.status !== 200) return unknown(`HTTP ${response.status}`);
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || Array.isArray(body) || typeof (body as { blocked?: unknown }).blocked !== "boolean") {
      return unknown("the reply carries no boolean blocked field");
    }
    const b = body as { blocked: boolean; country?: unknown; region?: unknown; ip?: unknown };
    const result: GeoblockResult = {
      status: b.blocked ? "blocked" : "allowed",
      allowed: !b.blocked,
      detail: b.blocked ? "the venue answered blocked" : "the venue answered not blocked",
    };
    const country = text(b.country);
    const region = text(b.region);
    const ip = text(b.ip);
    if (country) result.country = country;
    if (region) result.region = region;
    if (ip) result.ip = ip;
    return result;
  } catch (err) {
    // Any failure is unknown, never allowed.
    return unknown(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
  }
}

/** sk.geoblock: one helper per venue that publishes a check. */
export const geoblock = { polymarket: polymarketGeoblock } as const;
