import {
  GetBarsRequestSchema,
  GetIndicatorsBySnapshotRequestSchema,
  GetIndicatorsRequestSchema,
  GetMarketAnalysisBySnapshotRequestSchema,
  GetMarketAnalysisRequestSchema,
  InspectAsOfRequestSchema,
  JanusServiceError,
  LiveMarketRequestSchema,
  SearchSymbolsRequestSchema,
  SnapshotVersionSchema,
  type MarketCoreService,
} from '@tragent-janus/protocol';
import { z } from 'zod';

export const SnapshotRequestSchema = z.object({ snapshotVersion: SnapshotVersionSchema });

// All transports use the same protocol validation, defaults and snapshot lookup.
export async function readMarket(core: MarketCoreService, method: string, params: unknown) {
  switch (method) {
    case 'get_bars':
      return core.getBars(GetBarsRequestSchema.parse(params));
    case 'get_mark_price':
    case 'get_order_book':
    case 'get_recent_trades': {
      const req = LiveMarketRequestSchema.parse(params);
      const key = method === 'get_mark_price' ? 'getMarkPrice' : method === 'get_order_book' ? 'getOrderBook' : 'getRecentTrades';
      if (!core[key]) {
        throw new JanusServiceError('NOT_IMPLEMENTED_YET', 'Live market data is unavailable', 501);
      }
      return core[key](req);
    }
    case 'get_snapshot': {
      const { snapshotVersion } = SnapshotRequestSchema.parse(params);
      const snapshot = await core.getSnapshot(snapshotVersion);
      if (snapshot === null) {
        throw new JanusServiceError('SNAPSHOT_NOT_FOUND', 'Snapshot not found', 404);
      }
      return snapshot;
    }
    case 'get_indicators': {
      // Prevent a malformed snapshotVersion from silently falling through the union to a live query.
      if (params !== null && typeof params === 'object' && 'snapshotVersion' in params) {
        return core.getIndicators(GetIndicatorsBySnapshotRequestSchema.parse(params));
      }
      return core.getIndicators(GetIndicatorsRequestSchema.parse(params));
    }
    case 'inspect_as_of':
      return core.inspectAsOf(InspectAsOfRequestSchema.parse(params));
    case 'get_market_analysis': {
      const req = params !== null && typeof params === 'object' && 'snapshotVersion' in params
        ? GetMarketAnalysisBySnapshotRequestSchema.parse(params)
        : GetMarketAnalysisRequestSchema.parse(params);
      if (!core.getMarketAnalysis) {
        throw new JanusServiceError('NOT_IMPLEMENTED_YET', 'Market analysis is unavailable', 501);
      }
      return core.getMarketAnalysis(req);
    }
    case 'search_symbols': {
      const req = SearchSymbolsRequestSchema.parse(params ?? {});
      if (!core.searchSymbols) {
        throw new JanusServiceError('NOT_IMPLEMENTED_YET', 'Symbol search is unavailable', 501);
      }
      return { symbols: await core.searchSymbols(req) };
    }
    default:
      throw new JanusServiceError('INVALID_PARAMS', 'Unknown method', 400);
  }
}
