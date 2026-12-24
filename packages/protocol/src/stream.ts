import { z } from 'zod';
import {
  BarSchema,
  MarketQuoteSchema,
  MarketRefSchema,
  MarketTypeSchema,
  SnapshotMetaSchema,
  TimeframeSchema,
  VenueSchema,
} from './market.js';
import { IndicatorSeriesSchema } from './indicator.js';
import { CanonicalIndicatorRequestSchema } from './service.js';

export const LiveStreamStateSchema = z.enum([
  'connecting',
  'connected',
  'reconnecting',
  'disconnected',
  'error',
]);
export type LiveStreamState = z.infer<typeof LiveStreamStateSchema>;

export const SubscribeBarsRequestSchema = z.object({
  subscriptionId: z.string().min(1).max(128).optional(),
  market: MarketRefSchema,
  timeframe: TimeframeSchema,
  limit: z.number().int().min(1).max(1500).default(320),
  indicators: z.array(CanonicalIndicatorRequestSchema).max(32).optional(),
});
export type SubscribeBarsRequest = z.infer<typeof SubscribeBarsRequestSchema>;

export const UnsubscribeRequestSchema = z.object({
  subscriptionId: z.string().min(1).max(128),
});
export type UnsubscribeRequest = z.infer<typeof UnsubscribeRequestSchema>;

export const SubscribeQuotesRequestSchema = z.object({
  subscriptionId: z.string().min(1).max(128).optional(),
  markets: z.array(MarketRefSchema).min(1).max(64),
});
export type SubscribeQuotesRequest = z.infer<typeof SubscribeQuotesRequestSchema>;

export const SearchSymbolsRequestSchema = z.object({
  query: z.string().max(64).default(''),
  venue: VenueSchema.optional(),
  marketType: MarketTypeSchema.optional(),
  // Listing discovery is an explicit request for one instrument directory.
  listed: z.literal(true).optional(),
  limit: z.number().int().min(1).max(3000).default(40),
}).refine(req => req.listed ? !!req.venue && !!req.marketType : req.limit <= 100,
  'Exchange listings require venue and marketType. Normal search accepts up to 100 symbols.');
export type SearchSymbolsRequest = z.infer<typeof SearchSymbolsRequestSchema>;

export const LiveBarEventSchema = z.object({
  type: z.literal('live_bar'),
  market: MarketRefSchema,
  timeframe: TimeframeSchema,
  bar: BarSchema,
  meta: SnapshotMetaSchema,
  indicators: z.array(IndicatorSeriesSchema).optional(),
});
export type LiveBarEvent = z.infer<typeof LiveBarEventSchema>;

export const LiveStreamStatusEventSchema = z.object({
  type: z.literal('stream_status'),
  market: MarketRefSchema,
  timeframe: TimeframeSchema,
  state: LiveStreamStateSchema,
  message: z.string().max(256).optional(),
});
export type LiveStreamStatusEvent = z.infer<typeof LiveStreamStatusEventSchema>;

export const LiveStreamEventSchema = z.discriminatedUnion('type', [
  LiveBarEventSchema,
  LiveStreamStatusEventSchema,
]);
export type LiveStreamEvent = z.infer<typeof LiveStreamEventSchema>;

export const BridgeStreamEventFrameSchema = z.object({
  type: z.literal('stream_event'),
  subscriptionId: z.string().min(1).max(128),
  event: LiveStreamEventSchema,
});
export type BridgeStreamEventFrame = z.infer<typeof BridgeStreamEventFrameSchema>;

export const BridgeQuoteEventFrameSchema = z.object({
  type: z.literal('quote_event'),
  subscriptionId: z.string().min(1).max(128),
  quotes: z.array(MarketQuoteSchema),
});
export type BridgeQuoteEventFrame = z.infer<typeof BridgeQuoteEventFrameSchema>;
