/**
 * Errors, one class per thing the caller can act on, built from the API's
 * error envelope: {"error": {"code", "message", "docs_url", "request_id",
 * "plan", "resets_at", "upgrade_url", "block_reason_code"}}.
 */

export interface ErrorFields {
  status?: number | undefined;
  code?: string | undefined;
  docsUrl?: string | undefined;
  requestId?: string | undefined;
  plan?: string | undefined;
  resetsAt?: string | undefined;
  upgradeUrl?: string | undefined;
  blockReasonCode?: string | undefined;
  retryAfter?: number | undefined;
}

/** An error from the API or from this client. message is the API's own sentence. */
export class SkewtapeError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly docsUrl: string | undefined;
  readonly requestId: string | undefined;
  readonly plan: string | undefined;
  readonly resetsAt: string | undefined;
  readonly upgradeUrl: string | undefined;
  readonly blockReasonCode: string | undefined;
  /** The server's Retry-After in seconds, when it sent one. */
  readonly retryAfter: number | undefined;

  constructor(message: string, fields: ErrorFields = {}) {
    super(message);
    this.name = new.target.name;
    this.status = fields.status;
    this.code = fields.code;
    this.docsUrl = fields.docsUrl;
    this.requestId = fields.requestId;
    this.plan = fields.plan;
    this.resetsAt = fields.resetsAt;
    this.upgradeUrl = fields.upgradeUrl;
    this.blockReasonCode = fields.blockReasonCode;
    this.retryAfter = fields.retryAfter;
  }

  override toString(): string {
    const parts = [this.message];
    if (this.code) parts.push(`[${this.code}]`);
    if (this.requestId) parts.push(`(request ${this.requestId})`);
    return parts.join(" ");
  }
}

/** An order route() refuses to build (route.ts, route-hyperliquid.ts). Nothing was signed or sent. */
export class RouteError extends SkewtapeError {
  constructor(message: string) {
    super(message);
    this.name = "RouteError";
  }
}

/** The client cannot be built: no API key, or a bad option. */
export class ConfigurationError extends SkewtapeError {}
/** 400 invalid_request: a parameter the API refuses. */
export class InvalidRequestError extends SkewtapeError {}
/** 401 unauthorized: no valid API key; or 429 lookup_rate_limited: too many invalid keys from this address, never retried, since the fix is the key. */
export class AuthenticationError extends SkewtapeError {}
/** 403 forbidden_plan: the request needs another plan; .plan names it. */
export class ForbiddenPlanError extends SkewtapeError {}
/** 403 blocked: the data policy withholds the venue's data; .blockReasonCode says why. */
export class BlockedError extends SkewtapeError {}
/** 404 not_found. */
export class NotFoundError extends SkewtapeError {}
/** 429 rate_limited after the retries. */
export class RateLimitError extends SkewtapeError {}
/** 429 quota_exceeded: the plan's monthly quota; .resetsAt says when. */
export class QuotaExceededError extends SkewtapeError {}
/**
 * 5xx: the API failed; retry later, quoting .requestId to support. A 503
 * (code internal, the database out of reach for a moment) comes here only
 * after a GET's retries, or at once for the download link's POST;
 * .retryAfter is the server's Retry-After.
 */
export class ServerError extends SkewtapeError {}
/** A downloaded file's sha256 is not the one expected. */
export class ChecksumError extends SkewtapeError {
  constructor(
    readonly path: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`${path}: sha256 ${actual} is not the expected ${expected}`);
  }
}

const byCode: Record<string, new (message: string, fields?: ErrorFields) => SkewtapeError> = {
  invalid_request: InvalidRequestError,
  unauthorized: AuthenticationError,
  lookup_rate_limited: AuthenticationError,
  forbidden_plan: ForbiddenPlanError,
  blocked: BlockedError,
  not_found: NotFoundError,
  rate_limited: RateLimitError,
  quota_exceeded: QuotaExceededError,
};

/** The Retry-After header as seconds, when it is a number. */
export function retryAfterSeconds(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (raw === null) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(n, 0) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/**
 * The error for a non-2xx response: the envelope's code chooses the class, the
 * status decides when the body is not an envelope.
 */
export function errorFromResponse(status: number, headers: Headers, body: unknown): SkewtapeError {
  const envelope = body !== null && typeof body === "object" && "error" in body ? (body as { error: unknown }).error : undefined;
  const e = envelope !== null && typeof envelope === "object" ? (envelope as Record<string, unknown>) : {};
  const code = str(e.code);
  const message = str(e.message) ?? `HTTP ${status}${code ? ` ${code}` : ""}`;
  let cls = code ? byCode[code] : undefined;
  if (!cls) {
    if (status === 400) cls = InvalidRequestError;
    else if (status === 401) cls = AuthenticationError;
    else if (status === 404) cls = NotFoundError;
    else if (status === 429) cls = RateLimitError;
    else if (status >= 500) cls = ServerError;
    else cls = SkewtapeError;
  }
  return new cls(message, {
    status,
    code,
    docsUrl: str(e.docs_url),
    requestId: str(e.request_id) ?? headers.get("x-request-id") ?? undefined,
    plan: str(e.plan),
    resetsAt: str(e.resets_at),
    upgradeUrl: str(e.upgrade_url),
    blockReasonCode: str(e.block_reason_code),
    retryAfter: retryAfterSeconds(headers),
  });
}
