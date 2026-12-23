import type { VelaSymbolInfo, VelaWatchlistList } from '@tragent-janus/adapter-vela';
import {
  BarSnapshotSchema, formatMarketId, GetIndicatorsResponseSchema, GetMarketAnalysisResponseSchema,
  InspectAsOfRequestSchema, InspectAsOfResponseSchema, JanusServiceError, parseMarketId,
  SetMarketRequestSchema, SymbolCatalogEntrySchema, TIMEFRAME_MS,
  type BarSnapshot, type CanonicalIndicatorRequest, type GetMarketAnalysisResponse,
  type IndicatorSeries, type MarketRef, type SymbolCatalogEntry, type Timeframe,
} from '@tragent-janus/protocol';
import type { BridgeClient } from './bridgeClient';
import { localFixture } from './localFixture';

const venues = [
  ['binance', 'spot', 'Binance 现货'], ['binance', 'perp', 'Binance 永续'],
  ['okx', 'spot', 'OKX 现货'], ['okx', 'perp', 'OKX 永续'],
] as const;
const assets = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'LINK', 'AVAX', 'DOT'];

export const CURATED_WATCHLISTS: VelaWatchlistList[] = venues.map(([venue, marketType, name]) => ({
  id: `${venue}-${marketType}`, name,
  symbols: assets.map(asset => formatMarketId({
    venue, marketType, symbol: venue === 'binance'
      ? `${asset}USDT` : `${asset}-USDT${marketType === 'perp' ? '-SWAP' : ''}`,
  })),
}));

export const CURATED_OFFLINE_SYMBOLS: VelaSymbolInfo[] = CURATED_WATCHLISTS.flatMap(list =>
  list.symbols.map((symbol, i) => ({
    symbol, description: `${assets[i]} / USDT · ${list.name}`, exchange: list.name, type: 'crypto',
  })),
);

export async function searchSymbolsBridge(bridge: BridgeClient, query: string): Promise<SymbolCatalogEntry[]> {
  const term = query.trim().slice(0, 64);
  if (bridge.isConnected()) {
    const result = await bridge.rpc('search_symbols', { query: term });
    const entries = result && typeof result === 'object' && 'symbols' in result ? result.symbols : result;
    return SymbolCatalogEntrySchema.array().parse(entries)
      .filter(entry => entry.marketId === formatMarketId(entry.market));
  }
  return CURATED_OFFLINE_SYMBOLS
    .filter(s => `${s.symbol} ${s.description}`.toLowerCase().includes(term.toLowerCase()))
    .map(({ symbol, description, exchange }) => ({
      marketId: symbol, market: parseMarketId(symbol), description: description ?? symbol,
      exchange: exchange ?? '', type: 'crypto',
    }));
}

export async function fetchMarketAnalysis(
  bridge: BridgeClient, snapshotVersion: string,
): Promise<GetMarketAnalysisResponse | null> {
  if (!bridge.isConnected()) return null;
  const result = GetMarketAnalysisResponseSchema.parse(
    await bridge.rpc('get_market_analysis', { snapshotVersion }),
  );
  if (result.meta.snapshotVersion !== snapshotVersion) {
    throw new JanusServiceError('INVALID_PARAMS', 'Analysis snapshot version mismatch', 400);
  }
  const cutoff = result.meta.asOfMs;
  if (cutoff !== null) {
    const future = (openMs: number | null) =>
      openMs !== null && openMs + TIMEFRAME_MS[result.meta.timeframe] > cutoff;
    // A zone formed earlier can still reveal a future fill or break.
    if (result.candlePatterns?.some(hit => future(hit.openMs)) ||
        result.fairValueGaps?.some(hit => future(hit.formedOpenMs) || future(hit.filledAtOpenMs)) ||
        result.orderBlocks?.some(hit => future(hit.formedOpenMs) || future(hit.brokenAtOpenMs)) ||
        result.divergences?.some(hit => future(hit.confirmedOpenMs)) ||
        result.sessionVolumeProfiles?.some(hit => future(hit.endOpenMs))) {
      throw new JanusServiceError('INVALID_PARAMS', 'Analysis exceeds replay cutoff', 400);
    }
  }
  return result;
}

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

export function rewindCutoff(snapshot: BarSnapshot, count: number, asOfMs: number | null): number | null {
  const visible = asOfMs === null ? snapshot.bars : snapshot.bars.filter(bar => bar.closeMs <= asOfMs);
  const target = visible.at(-count - 1);
  // Some venues report the last millisecond of the interval as the close. The
  // bridge includes the bar only after the full interval has elapsed.
  return target ? Math.max(target.closeMs, target.openMs + TIMEFRAME_MS[snapshot.meta.timeframe]) : null;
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

export async function fetchMarket(bridge: BridgeClient, req: MarketRequest, allowDemo: boolean): Promise<{
  snapshot: BarSnapshot; indicators: IndicatorSeries[]; offline: boolean;
}> {
  const { market, timeframe, limit, indicators = [] } = SetMarketRequestSchema.parse(req);
  if (!bridge.isConnected()) {
    if (!allowDemo) {
      throw new JanusServiceError('WORKBENCH_DISCONNECTED', '请先重新连接本机桥，当前快照已保留', 503);
    }
    return { snapshot: await localFixture(market, timeframe, limit, req.asOfMs), indicators: [], offline: true };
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
