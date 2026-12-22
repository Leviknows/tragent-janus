import { z } from 'zod';
import {
  MarketRefSchema,
  SnapshotMetaSchema,
  SnapshotVersionSchema,
  TimeframeSchema,
} from './market.js';

export const StructureDetectorSchema = z.enum([
  'candle_patterns',
  'fair_value_gaps',
  'order_blocks',
  'divergences',
  'session_volume_profiles',
]);
export type StructureDetector = z.infer<typeof StructureDetectorSchema>;

export const ALL_STRUCTURE_DETECTORS: readonly StructureDetector[] = StructureDetectorSchema.options;

export const CandlePatternHitSchema = z.object({
  index: z.number().int().nonnegative(),
  openMs: z.number().int().nonnegative(),
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(128),
  short: z.string().min(1).max(64),
  direction: z.enum(['bullish', 'bearish', 'neutral']),
  kind: z.enum(['reversal', 'continuation', 'indecision']),
  bars: z.number().int().positive(),
});
export type CandlePatternHit = z.infer<typeof CandlePatternHitSchema>;

export const FairValueGapItemSchema = z.object({
  index: z.number().int().nonnegative(),
  openMs: z.number().int().nonnegative(),
  formedIndex: z.number().int().nonnegative(),
  formedOpenMs: z.number().int().nonnegative(),
  direction: z.enum(['up', 'down']),
  top: z.number().finite(),
  bottom: z.number().finite(),
  filledAtIndex: z.number().int().nonnegative().nullable(),
  filledAtOpenMs: z.number().int().nonnegative().nullable(),
  open: z.boolean(),
});
export type FairValueGapItem = z.infer<typeof FairValueGapItemSchema>;

export const OrderBlockItemSchema = z.object({
  kind: z.enum(['bullish', 'bearish']),
  index: z.number().int().nonnegative(),
  openMs: z.number().int().nonnegative(),
  formedIndex: z.number().int().nonnegative(),
  formedOpenMs: z.number().int().nonnegative(),
  swingIndex: z.number().int().nonnegative(),
  swingOpenMs: z.number().int().nonnegative(),
  top: z.number().finite(),
  bottom: z.number().finite(),
  brokenAtIndex: z.number().int().nonnegative().nullable(),
  brokenAtOpenMs: z.number().int().nonnegative().nullable(),
  active: z.boolean(),
});
export type OrderBlockItem = z.infer<typeof OrderBlockItemSchema>;

export const DivergenceItemSchema = z.object({
  kind: z.enum(['bullish', 'bearish']),
  hidden: z.boolean(),
  fromIndex: z.number().int().nonnegative(),
  fromOpenMs: z.number().int().nonnegative(),
  toIndex: z.number().int().nonnegative(),
  toOpenMs: z.number().int().nonnegative(),
  confirmedIndex: z.number().int().nonnegative(),
  confirmedOpenMs: z.number().int().nonnegative(),
  valueFrom: z.number().finite(),
  valueTo: z.number().finite(),
  priceFrom: z.number().finite(),
  priceTo: z.number().finite(),
});
export type DivergenceItem = z.infer<typeof DivergenceItemSchema>;

export const SessionVolumeProfileItemSchema = z.object({
  startIndex: z.number().int().nonnegative(),
  endIndex: z.number().int().nonnegative(),
  startOpenMs: z.number().int().nonnegative(),
  endOpenMs: z.number().int().nonnegative(),
  sessionTimeMs: z.number().int().nonnegative(),
  low: z.number().finite(),
  high: z.number().finite(),
  rowHeight: z.number().finite().nonnegative(),
  totalVolume: z.number().finite().nonnegative(),
  poc: z.number().finite(),
  valueAreaLow: z.number().finite(),
  valueAreaHigh: z.number().finite(),
  valueAreaRows: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
  rowCount: z.number().int().positive(),
});
export type SessionVolumeProfileItem = z.infer<typeof SessionVolumeProfileItemSchema>;

export const AnalysisOptionsSchema = z.object({
  detectors: z.array(StructureDetectorSchema).min(1).max(5).default([...ALL_STRUCTURE_DETECTORS]),
  patternLookbackBars: z.number().int().min(1).max(500).default(50),
  fvgMinPercent: z.number().finite().min(0).max(100).default(0),
  orderBlockLength: z.number().int().min(1).max(50).default(5),
  divergenceRsiPeriod: z.number().int().min(2).max(100).default(14),
  divergenceLeft: z.number().int().min(1).max(50).default(5),
  divergenceRight: z.number().int().min(1).max(50).default(5),
  includeHiddenDivergences: z.boolean().default(false),
  svpRows: z.number().int().min(4).max(200).default(24),
  svpValueArea: z.number().finite().min(1).max(100).default(70),
  maxItemsPerDetector: z.number().int().min(1).max(200).default(50),
});
export type AnalysisOptions = z.infer<typeof AnalysisOptionsSchema>;

export const GetMarketAnalysisBySnapshotRequestSchema = AnalysisOptionsSchema.extend({
  snapshotVersion: SnapshotVersionSchema,
});
export type GetMarketAnalysisBySnapshotRequest = z.infer<typeof GetMarketAnalysisBySnapshotRequestSchema>;

export const GetMarketAnalysisByQueryRequestSchema = AnalysisOptionsSchema.extend({
  market: MarketRefSchema,
  timeframe: TimeframeSchema,
  limit: z.number().int().min(1).max(1500).default(200),
  fromMs: z.number().int().nonnegative().optional(),
  toMs: z.number().int().nonnegative().optional(),
  asOfMs: z.number().int().nonnegative().nullable().optional(),
  includeUnclosed: z.boolean().default(true),
});
export type GetMarketAnalysisByQueryRequest = z.infer<typeof GetMarketAnalysisByQueryRequestSchema>;

export const GetMarketAnalysisRequestSchema = z.union([
  GetMarketAnalysisBySnapshotRequestSchema,
  GetMarketAnalysisByQueryRequestSchema,
]);
export type GetMarketAnalysisRequest = z.infer<typeof GetMarketAnalysisRequestSchema>;

export const GetMarketAnalysisResponseSchema = z.object({
  meta: SnapshotMetaSchema,
  candlePatterns: z.array(CandlePatternHitSchema).optional(),
  fairValueGaps: z.array(FairValueGapItemSchema).optional(),
  orderBlocks: z.array(OrderBlockItemSchema).optional(),
  divergences: z.array(DivergenceItemSchema).optional(),
  sessionVolumeProfiles: z.array(SessionVolumeProfileItemSchema).optional(),
});
export type GetMarketAnalysisResponse = z.infer<typeof GetMarketAnalysisResponseSchema>;
