/**
 * Skewtape: prediction-market data across venues in one schema.
 *
 *     import { Skewtape } from "skewtape";
 *     const sk = new Skewtape(); // the key from SKEWTAPE_API_KEY, or { apiKey }
 *     for await (const event of sk.events({ minConfidence: 0.9, resolutionEqual: true })) {
 *       console.log(event.event_id, event.question_canonical);
 *     }
 *
 * sk.kalshi() is the optional live Kalshi client under the user's own Kalshi
 * membership (src/kalshi.ts), apart from the API: Skewtape's Kalshi data
 * comes from the calls above.
 *
 * The hand-written facade lives in src/; src/generated/schema.d.ts is
 * generated from the OpenAPI document and never edited.
 */

export {
  DEFAULT_BASE_URL,
  DEFAULT_PAGE_SIZE,
  ENV_API_KEY,
  MAX_PAGE_SIZE,
  Paginated,
  Skewtape,
  activeMembers,
  type Bundle,
  type BundleDownloadOptions,
  type BundleFile,
  type Candle,
  type CandlesOptions,
  type DownloadURL,
  type EventsOptions,
  type Fee,
  type FeesOptions,
  type Fill,
  type FillsOptions,
  type ListOptions,
  type Market,
  type MarketsOptions,
  type MatchedEvent,
  type MatchedEventMember,
  type Page,
  type Resolution,
  type ResolutionLedgerAgreement,
  type ResolutionLedgerEntry,
  type ResolutionLedgerMember,
  type ResolutionLedgerOptions,
  type ResolutionsOptions,
  type SkBacktestOptions,
  type SkewtapeOptions,
  type Venue,
} from "./client.js";
export {
  BacktestError,
  backtestToJSON,
  runBacktest,
  type BacktestOptions,
  type BacktestResult,
  type BacktestWarning,
  type PositionResult,
  type Totals,
  type Trade,
  type TradeResult,
} from "./backtest.js";
export { downloadFile, verifyChecksums, type DownloadOptions } from "./download.js";
export { Rat, fractionStr, roundHalfUp } from "./exact.js";
export { FeeError, feeRowOf, makerFeeRaw, microsToRaw, selectFeeRow, takerFeeRaw, type FeeRow, type FeeRowInput } from "./fees.js";
export {
  DEFAULT_KALSHI_BASE_URL,
  KALSHI_VENUES,
  Kalshi,
  KalshiError,
  PERIODS,
  kalshiTickers,
  seriesTickerOf,
  type KalshiCandlestick,
  type KalshiCandlesticksOptions,
  type KalshiEventLike,
  type KalshiLevel,
  type KalshiMarket,
  type KalshiMarketsOptions,
  type KalshiOHLC,
  type KalshiOptions,
  type KalshiOrderbook,
  type KalshiPeriod,
  type KalshiTrade,
  type KalshiTradesOptions,
} from "./kalshi.js";
export {
  BookUnavailable,
  DEFAULT_BOOK_READERS,
  KALSHI_FRACTION_MICRO,
  quoteFromContext,
  readKalshiBook,
  readPolymarketBook,
  type BookReader,
  type BookRequest,
  type QuoteContext,
  type QuoteContextMember,
  type QuoteOptions,
} from "./quote.js";
export {
  InvalidQuoteInputError,
  QuoteError,
  RuleMismatchError,
  VenueUnreachableError,
  computeQuote,
  type Book,
  type Leg,
  type Level,
  type QuoteInput,
  type QuoteResult,
  type Skip,
  type VenueQuote,
} from "./quote-math.js";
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
export {
  POLYMARKET_EXCHANGES,
  PolymarketOrder,
  RouteError,
  route,
  type PolymarketRoute,
  type PolymarketTypedData,
  type RouteInput,
} from "./route.js";
export {
  HYPERLIQUID_EXCHANGE_URL,
  HYPERLIQUID_TESTNET_EXCHANGE_URL,
  HyperliquidApproveBuilderFee,
  HyperliquidOrder,
  hyperliquidApproveBuilderFee,
  type HyperliquidRoute,
} from "./route-hyperliquid.js";
export { geoblock, type GeoblockResult, type GeoblockOptions } from "./geoblock.js";
export { Stream, feedUrl, type FeedMessage, type FeedSocket, type FeedSocketConstructor, type StreamOptions } from "./stream.js";
export { VERSION } from "./version.js";
export type { components, paths } from "./generated/schema.js";
