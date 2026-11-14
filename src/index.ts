/**
 * Skewtape: prediction-market data across venues in one schema.
 *
 *     import { Skewtape } from "skewtape";
 *     const sk = new Skewtape(); // the key from SKEWTAPE_API_KEY, or { apiKey }
 *     for await (const event of sk.events({ minConfidence: 0.9, resolutionEqual: true })) {
 *       console.log(event.event_id, event.question_canonical);
 *     }
 *
 * The hand-written facade lives in src/; src/generated/schema.d.ts is
 * generated from the OpenAPI document and never edited.
 */

export {
  DEFAULT_BASE_URL,
  ENV_API_KEY,
  Paginated,
  Skewtape,
  activeMembers,
  type Candle,
  type CandlesOptions,
  type EventsOptions,
  type Fee,
  type FeesOptions,
  type Fill,
  type FillsOptions,
  type Market,
  type MarketsOptions,
  type MatchedEvent,
  type MatchedEventMember,
  type Page,
  type Resolution,
  type ResolutionsOptions,
  type SkewtapeOptions,
  type Venue,
} from "./client.js";
export { downloadFile, verifyChecksums, type DownloadOptions } from "./download.js";
export {
  AuthenticationError,
  BlockedError,
  ChecksumError,
  ConfigurationError,
  ForbiddenPlanError,
  InvalidRequestError,
  NotFoundError,
  QuotaExceededError,
  RateLimitError,
  ServerError,
  SkewtapeError,
} from "./errors.js";
export { VERSION } from "./version.js";
export type { components, paths } from "./generated/schema.js";
