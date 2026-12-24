import { z } from 'zod';
import {
  BarSnapshotSchema,
  MarketRefSchema,
  SnapshotMetaSchema,
  SnapshotVersionSchema,
  TimeframeSchema,
  type BarSnapshot,
  type MarketQuote,
  type MarketRef,
  type OrderBook,
  type RecentTrades,
  type SnapshotVersion,
  type SymbolCatalogEntry,
} from './market.js';
import {
  CanonicalIndicatorKindSchema,
  IndicatorParamValueSchema,
  IndicatorSeriesSchema,
} from './indicator.js';
import type {
  GetMarketAnalysisRequest,
  GetMarketAnalysisResponse,
} from './analysis.js';
import type {
  LiveStreamEvent,
  SearchSymbolsRequest,
  SubscribeBarsRequest,
} from './stream.js';

export const JanusErrorCodeSchema = z.enum([
  'INVALID_PARAMS',
  'SNAPSHOT_NOT_FOUND',
  'NOT_FOUND',
  'UPSTREAM_ERROR',
  'RATE_LIMITED',
  'UNAUTHORIZED',
  'FORBIDDEN_ORIGIN',
  'PRIVACY_VIOLATION',
  'WORKBENCH_DISCONNECTED',
  'NOT_IMPLEMENTED_YET',
]);
export type JanusErrorCode = z.infer<typeof JanusErrorCodeSchema>;

export const CanonicalIndicatorRequestSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  kind: CanonicalIndicatorKindSchema,
  params: z.record(z.string(), IndicatorParamValueSchema).optional(),
});
export type CanonicalIndicatorRequest = z.infer<typeof CanonicalIndicatorRequestSchema>;

export const GetBarsRequestSchema = z.object({
  market: MarketRefSchema,
  timeframe: TimeframeSchema,
  limit: z.number().int().min(1).max(1500).default(200),
  fromMs: z.number().int().nonnegative().optional(),
  toMs: z.number().int().nonnegative().optional(),
  asOfMs: z.number().int().nonnegative().nullable().optional(),
  includeUnclosed: z.boolean().default(true),
});
export type GetBarsRequest = z.infer<typeof GetBarsRequestSchema>;

// Live only. Never silently ignore a historical cutoff.
export const LiveMarketRequestSchema = z.strictObject({
  market: MarketRefSchema.extend({ symbol: z.string().max(64).regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/) }).strict(),
});
export type LiveMarketRequest = z.infer<typeof LiveMarketRequestSchema>;

export const GetIndicatorsBySnapshotRequestSchema = z.object({
  snapshotVersion: SnapshotVersionSchema,
  indicators: z.array(CanonicalIndicatorRequestSchema).min(1).max(32),
});
export type GetIndicatorsBySnapshotRequest = z.infer<typeof GetIndicatorsBySnapshotRequestSchema>;

export const GetIndicatorsByQueryRequestSchema = GetBarsRequestSchema.extend({
  indicators: z.array(CanonicalIndicatorRequestSchema).min(1).max(32),
});
export type GetIndicatorsByQueryRequest = z.infer<typeof GetIndicatorsByQueryRequestSchema>;

export const GetIndicatorsRequestSchema = z.union([
  GetIndicatorsBySnapshotRequestSchema,
  GetIndicatorsByQueryRequestSchema,
]);
export type GetIndicatorsRequest = z.infer<typeof GetIndicatorsRequestSchema>;

export const GetIndicatorsResponseSchema = z.object({
  meta: SnapshotMetaSchema,
  series: z.array(IndicatorSeriesSchema),
});
export type GetIndicatorsResponse = z.infer<typeof GetIndicatorsResponseSchema>;

export const InspectAsOfRequestSchema = z.object({
  market: MarketRefSchema,
  timeframe: TimeframeSchema,
  asOfMs: z.number().int().nonnegative(),
  limit: z.number().int().min(1).max(1500).default(200),
  indicators: z.array(CanonicalIndicatorRequestSchema).default([]),
});
export type InspectAsOfRequest = z.infer<typeof InspectAsOfRequestSchema>;

export const InspectAsOfResponseSchema = z.object({
  snapshot: BarSnapshotSchema,
  indicators: z.array(IndicatorSeriesSchema),
});
export type InspectAsOfResponse = z.infer<typeof InspectAsOfResponseSchema>;

export class JanusServiceError extends Error {
  readonly code: JanusErrorCode;
  readonly statusCode: number;
  readonly details?: Record<string, unknown>;

  constructor(
    code: JanusErrorCode,
    message: string,
    statusCode = 500,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'JanusServiceError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export interface MarketCoreService {
  getBars(req: GetBarsRequest): Promise<BarSnapshot>;
  getMarkPrice?(req: LiveMarketRequest): Promise<MarketQuote>;
  getOrderBook?(req: LiveMarketRequest): Promise<OrderBook>;
  getRecentTrades?(req: LiveMarketRequest): Promise<RecentTrades>;
  getSnapshot(snapshotVersion: SnapshotVersion): Promise<BarSnapshot | null>;
  getIndicators(req: GetIndicatorsRequest): Promise<GetIndicatorsResponse>;
  inspectAsOf(req: InspectAsOfRequest): Promise<InspectAsOfResponse>;
  getMarketAnalysis?(req: GetMarketAnalysisRequest): Promise<GetMarketAnalysisResponse>;
  searchSymbols?(req?: SearchSymbolsRequest): Promise<SymbolCatalogEntry[]>;
  subscribeBars?(
    req: Omit<SubscribeBarsRequest, 'subscriptionId'>,
    onEvent: (event: LiveStreamEvent) => void,
  ): () => void;
  subscribeQuotes?(
    markets: readonly MarketRef[],
    onQuotes: (quotes: MarketQuote[]) => void,
  ): () => void;
  close?(): Promise<void>;
}
