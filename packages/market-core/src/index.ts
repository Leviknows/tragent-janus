export { createMarketCore, type MarketCoreOptions } from './core.js';
export { computeMarketAnalysis } from './analysis.js';
export { CURATED_SYMBOLS, searchSymbols } from './catalog.js';
export type { MinimalWebSocket } from './stream.js';
export {
  createExchangeFetcher,
  normalizeBinanceSymbol,
  normalizeOkxSymbol,
  parseBinanceKlines,
  parseOkxCandles,
  type ExchangeOptions,
} from './exchanges.js';
export { VenueRateLimiter, type RateLimitConfig, type RateLimits } from './rateLimiter.js';
export { SnapshotCache, buildBarSnapshot, detectGaps, truncateBarsForRequest } from './snapshot.js';
export { computeCanonicalIndicator, computeCanonicalIndicators } from './indicators.js';
export {
  JanusServiceError,
  type AnalysisOptions,
  type Bar,
  type BarSnapshot,
  type CanonicalIndicatorKind,
  type CanonicalIndicatorRequest,
  type Gap,
  type GetBarsRequest,
  type GetIndicatorsRequest,
  type GetIndicatorsResponse,
  type GetMarketAnalysisRequest,
  type GetMarketAnalysisResponse,
  type IndicatorPoint,
  type IndicatorSeries,
  type IndicatorSpec,
  type InspectAsOfRequest,
  type InspectAsOfResponse,
  type LiveBarEvent,
  type LiveStreamEvent,
  type MarketCoreService,
  type MarketQuote,
  type MarketRef,
  type MarketType,
  type SearchSymbolsRequest,
  type SnapshotMeta,
  type SnapshotVersion,
  type SubscribeBarsRequest,
  type SymbolCatalogEntry,
  type Timeframe,
  type Venue,
} from '@tragent-janus/protocol';
