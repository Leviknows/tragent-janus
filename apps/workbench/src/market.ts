import {
  BarSnapshotSchema, GetIndicatorsResponseSchema, InspectAsOfRequestSchema,
  InspectAsOfResponseSchema, JanusServiceError, SetMarketRequestSchema,
  type BarSnapshot, type CanonicalIndicatorRequest, type IndicatorSeries, type MarketRef,
  type Timeframe,
} from '@tragent-janus/protocol';
import type { BridgeClient } from './bridgeClient';
import { localFixture } from './localFixture';

export interface MarketRequest {
  market: MarketRef;
  timeframe: Timeframe;
  limit?: number;
  indicators?: CanonicalIndicatorRequest[];
  asOfMs?: number | null;
}

export function drawingKey({ market, timeframe }: MarketRequest): string {
  return `janus:drawings:v1:${market.venue}:${market.marketType}:${market.symbol}:${timeframe}`;
}

export async function fetchIndicators(
  bridge: BridgeClient, snapshotVersion: string, indicators: CanonicalIndicatorRequest[],
): Promise<IndicatorSeries[]> {
  if (!indicators.length) return [];
  const result = GetIndicatorsResponseSchema.parse(
    await bridge.rpc('get_indicators', { snapshotVersion, indicators }),
  );
  if (result.meta.snapshotVersion !== snapshotVersion) {
    throw new JanusServiceError('INVALID_PARAMS', 'Indicator snapshot version mismatch', 400);
  }
  return result.series;
}

export async function fetchMarket(bridge: BridgeClient, req: MarketRequest): Promise<{
  snapshot: BarSnapshot; indicators: IndicatorSeries[]; offline: boolean;
}> {
  const { market, timeframe, limit, indicators = [] } = SetMarketRequestSchema.parse(req);
  if (!bridge.isConnected()) {
    return { snapshot: await localFixture(market, timeframe, limit), indicators: [], offline: true };
  }
  if (req.asOfMs != null) {
    const params = InspectAsOfRequestSchema.parse({ market, timeframe, limit, indicators, asOfMs: req.asOfMs });
    const result = InspectAsOfResponseSchema.parse(await bridge.rpc('inspect_as_of', params));
    if (result.snapshot.meta.asOfMs !== req.asOfMs) {
      throw new JanusServiceError('INVALID_PARAMS', 'Replay cutoff mismatch', 400);
    }
    return { ...result, offline: false };
  }
  const snapshot = BarSnapshotSchema.parse(await bridge.rpc('get_bars', { market, timeframe, limit }));
  const series = await fetchIndicators(bridge, snapshot.meta.snapshotVersion, indicators);
  return { snapshot, indicators: series, offline: false };
}
