import { z } from 'zod';

export const VenueSchema = z.enum(['binance', 'okx']);
export type Venue = z.infer<typeof VenueSchema>;

export const MarketTypeSchema = z.enum(['spot', 'perp']);
export type MarketType = z.infer<typeof MarketTypeSchema>;

export const TimeframeSchema = z.enum(['1m', '5m', '15m', '1h', '4h', '1d']);
export type Timeframe = z.infer<typeof TimeframeSchema>;

export const TIMEFRAME_MS: Readonly<Record<Timeframe, number>> = {
  '1m': 60_000,
  '5m': 300_000,
  '15m': 900_000,
  '1h': 3_600_000,
  '4h': 14_400_000,
  '1d': 86_400_000,
};

export const MarketRefSchema = z.object({
  venue: VenueSchema,
  marketType: MarketTypeSchema,
  symbol: z.string().min(1).max(64),
});
export type MarketRef = z.infer<typeof MarketRefSchema>;

export const BarSchema = z
  .object({
    openMs: z.number().int().nonnegative(),
    closeMs: z.number().int().nonnegative(),
    open: z.number().finite(),
    high: z.number().finite(),
    low: z.number().finite(),
    close: z.number().finite(),
    volume: z.number().finite().nonnegative(),
    closed: z.boolean(),
  })
  .refine(
    (b) =>
      b.closeMs > b.openMs &&
      b.high >= b.low &&
      b.high >= b.open &&
      b.high >= b.close &&
      b.low <= b.open &&
      b.low <= b.close,
    { message: 'Invalid OHLCV bar boundary invariants' },
  );
export type Bar = z.infer<typeof BarSchema>;

export const GapSchema = z
  .object({
    fromMs: z.number().int().nonnegative(),
    toMs: z.number().int().nonnegative(),
    missingBars: z.number().int().positive(),
  })
  .refine((g) => g.toMs >= g.fromMs, {
    message: 'Gap toMs must be >= fromMs',
  });
export type Gap = z.infer<typeof GapSchema>;

export const SnapshotVersionSchema = z.string().regex(/^[a-f0-9]{64}$/);
export type SnapshotVersion = z.infer<typeof SnapshotVersionSchema>;

export const SnapshotMetaSchema = z.object({
  snapshotVersion: SnapshotVersionSchema,
  market: MarketRefSchema,
  timeframe: TimeframeSchema,
  fromMs: z.number().int().nonnegative(),
  toMs: z.number().int().nonnegative(),
  asOfMs: z.number().int().nonnegative().nullable(),
  barCount: z.number().int().nonnegative(),
  hasUnclosedTail: z.boolean(),
  gaps: z.array(GapSchema),
  generatedAtMs: z.number().int().nonnegative(),
});
export type SnapshotMeta = z.infer<typeof SnapshotMetaSchema>;

export const BarSnapshotSchema = z.object({
  meta: SnapshotMetaSchema,
  bars: z.array(BarSchema),
});
export type BarSnapshot = z.infer<typeof BarSnapshotSchema>;

export interface SnapshotHashInput {
  market: MarketRef;
  timeframe: Timeframe;
  asOfMs: number | null;
  bars: readonly Bar[];
  gaps: readonly Gap[];
}

/**
 * Produces a deterministic canonical JSON string for SHA-256 snapshot versioning.
 * Identical inputs always yield identical byte sequences across runtimes.
 */
export function canonicalizeSnapshotInput(input: SnapshotHashInput): string {
  return JSON.stringify({
    v: 1,
    market: {
      venue: input.market.venue,
      marketType: input.market.marketType,
      symbol: input.market.symbol,
    },
    timeframe: input.timeframe,
    asOfMs: input.asOfMs,
    bars: input.bars.map((b) => [
      b.openMs,
      b.closeMs,
      b.open,
      b.high,
      b.low,
      b.close,
      b.volume,
      b.closed ? 1 : 0,
    ]),
    gaps: input.gaps.map((g) => [g.fromMs, g.toMs, g.missingBars]),
  });
}
