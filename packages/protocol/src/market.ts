import { z } from 'zod';

export const VenueSchema = z.enum(['binance', 'okx']);
export type Venue = z.infer<typeof VenueSchema>;

export const MarketTypeSchema = z.enum(['spot', 'perp']);
export type MarketType = z.infer<typeof MarketTypeSchema>;

export const TimeframeSchema = z.enum([
  '1m', '3m', '5m', '15m', '30m', '45m', '1h', '2h', '3h', '4h', '6h', '8h', '12h', '1d', '1w', '1M',
]);
export type Timeframe = z.infer<typeof TimeframeSchema>;

// A month has no fixed duration. Use shiftBar for any calendar-aware operation.
export const TIMEFRAME_MS: Readonly<Record<Exclude<Timeframe, '1M'>, number>> = {
  '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000, '45m': 2_700_000,
  '1h': 3_600_000, '2h': 7_200_000, '3h': 10_800_000, '4h': 14_400_000, '6h': 21_600_000,
  '8h': 28_800_000, '12h': 43_200_000, '1d': 86_400_000, '1w': 604_800_000,
};

export function barOpen(ms: number, tf: Timeframe): number {
  if (tf === '1M') return shiftBar(ms, tf, 0);
  const offset = tf === '1w' ? 4 * TIMEFRAME_MS['1d'] : 0; // Monday 00:00 UTC
  return Math.floor((ms - offset) / TIMEFRAME_MS[tf]) * TIMEFRAME_MS[tf] + offset;
}

/** Steps between UTC candle boundaries. One step from an open is its exclusive close. */
export function shiftBar(openMs: number, tf: Timeframe, count = 1): number {
  if (tf !== '1M') return openMs + count * TIMEFRAME_MS[tf];
  const date = new Date(openMs);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + count, 1);
}

export const MarketRefSchema = z.object({
  venue: VenueSchema,
  marketType: MarketTypeSchema,
  symbol: z.string().min(1).max(64),
});
export type MarketRef = z.infer<typeof MarketRefSchema>;

export function formatMarketId(market: MarketRef): string {
  const symbol = market.symbol.trim().toUpperCase();
  const prefix = market.venue === 'okx'
    ? (market.marketType === 'perp' ? 'OKX_PERP' : 'OKX')
    : (market.marketType === 'perp' ? 'BINANCE_PERP' : 'BINANCE');
  return `${prefix}:${symbol}`;
}

export function parseMarketId(raw: string): MarketRef {
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) throw new Error('Empty market id');
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx === -1) {
    return MarketRefSchema.parse({ venue: 'binance', marketType: 'spot', symbol: trimmed });
  }
  const prefix = trimmed.slice(0, colonIdx);
  const symbol = trimmed.slice(colonIdx + 1).trim();
  if (!symbol) throw new Error(`Missing symbol in market id: ${raw}`);
  switch (prefix) {
    case 'BINANCE':
      return MarketRefSchema.parse({ venue: 'binance', marketType: 'spot', symbol });
    case 'BINANCE_PERP':
      return MarketRefSchema.parse({ venue: 'binance', marketType: 'perp', symbol });
    case 'OKX':
      return MarketRefSchema.parse({ venue: 'okx', marketType: 'spot', symbol });
    case 'OKX_PERP':
      return MarketRefSchema.parse({ venue: 'okx', marketType: 'perp', symbol });
    default:
      throw new Error(`Unsupported market prefix: ${prefix}`);
  }
}

export const SymbolCatalogEntrySchema = z.object({
  marketId: z.string().min(1).max(96),
  market: MarketRefSchema,
  description: z.string().min(1).max(160),
  exchange: z.string().min(1).max(64),
  type: z.literal('crypto').default('crypto'),
  pricePrecision: z.number().int().min(0).max(12).optional(),
});
export type SymbolCatalogEntry = z.infer<typeof SymbolCatalogEntrySchema>;

export const MarketQuoteSchema = z.object({
  marketId: z.string().min(1).max(96),
  market: MarketRefSchema,
  last: z.number().finite(),
  open: z.number().finite().optional(),
  high: z.number().finite().optional(),
  low: z.number().finite().optional(),
  change: z.number().finite().optional(),
  changePercent: z.number().finite().optional(),
  // 24h in venue-native units (contracts for OKX swaps). Use quoteVolume
  // for reported turnover. baseVolume never contains a count of contracts.
  volume: z.number().finite().nonnegative().optional(),
  quoteVolume: z.number().finite().nonnegative().optional(),
  baseVolume: z.number().finite().nonnegative().optional(),
  timeMs: z.number().int().nonnegative(),
});
export type MarketQuote = z.infer<typeof MarketQuoteSchema>;

// Keep exchange decimals intact. Consumers copy prices and derive display totals separately.
const positiveDecimal = z.string().max(40).regex(/^\d+(?:\.\d+)?$/).refine(value => Number(value) > 0);
const bookSide = z.array(z.tuple([positiveDecimal, positiveDecimal])).min(1).max(20);
export const OrderBookSchema = z.object({
  market: MarketRefSchema,
  receivedAtMs: z.number().int().nonnegative(),
  // Binance spot snapshots only provide an update ID, no event timestamp.
  eventMs: z.number().int().nonnegative().nullable(),
  bids: bookSide,
  asks: bookSide,
}).refine(({ bids, asks }) =>
  Number(bids[0]?.[0]) < Number(asks[0]?.[0]) &&
  bids.every(([price], i) => i === 0 || Number(price) < Number(bids[i - 1]![0])) &&
  asks.every(([price], i) => i === 0 || Number(price) > Number(asks[i - 1]![0])),
  'Expected a non-crossed book ordered best first');
export type OrderBook = z.infer<typeof OrderBookSchema>;

const publicTrade = z.object({
  id: z.string().max(40).regex(/^(0|[1-9]\d*)$/),
  timeMs: z.number().int().positive(),
  side: z.enum(['buy', 'sell']),
  price: positiveDecimal,
  size: positiveDecimal,
});
export type PublicTrade = z.infer<typeof publicTrade>;

// Both sides of the bridge consume the same bounded, newest-first sample.
// IDs can exceed Number.MAX_SAFE_INTEGER. Break millisecond ties as decimal strings.
export const RecentTradesSchema = z.object({
  market: MarketRefSchema,
  receivedAtMs: z.number().int().positive(),
  trades: z.array(publicTrade).max(100),
}).transform(({ market, receivedAtMs, trades }, ctx) => {
  const unique = new Map<string, PublicTrade>();
  for (const trade of trades) {
    const previous = unique.get(trade.id);
    if (trade.timeMs > receivedAtMs + 5_000 || (previous &&
        (previous.timeMs !== trade.timeMs || previous.side !== trade.side ||
         previous.price !== trade.price || previous.size !== trade.size))) {
      ctx.addIssue({ code: 'custom', message: 'Invalid public trade' });
      return z.NEVER;
    }
    unique.set(trade.id, trade);
  }
  return { market, receivedAtMs, trades: [...unique.values()].sort((a, b) =>
    b.timeMs - a.timeMs || b.id.length - a.id.length || b.id.localeCompare(a.id)) };
});
export type RecentTrades = z.infer<typeof RecentTradesSchema>;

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
