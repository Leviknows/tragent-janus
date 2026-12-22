import type { AdapterFeedBridge } from '@tragent-janus/adapter-tradecanvas';
import { BarSnapshotSchema, parseMarketId, type MarketRef } from '@tragent-janus/protocol';
import type { BridgeClient } from './bridgeClient';
import { localFixture } from './localFixture';
import { searchSymbolsBridge } from './market';

export function createFeedBridge(bridge: BridgeClient, cutoff: () => number | null): AdapterFeedBridge {
  return {
    async getBars({ market, timeframe, countBack, before }) {
      const limit = Math.min(1500, Math.max(1, countBack));
      const asOfMs = cutoff();
      if (before !== undefined && before <= 0) return [];
      if (!bridge.isConnected()) {
        const { bars } = await localFixture(market, timeframe, 1500, asOfMs);
        return bars.filter(bar => before === undefined || bar.openMs < before).slice(-limit);
      }
      const result = await bridge.rpc('get_bars', {
        market, timeframe, limit,
        ...(before !== undefined && { toMs: before - 1 }),
        ...(asOfMs !== null && { asOfMs, includeUnclosed: false }),
      });
      const { bars } = BarSnapshotSchema.parse(result);
      return bars.filter(bar => (before === undefined || bar.openMs < before) &&
        (asOfMs === null || bar.closeMs <= asOfMs));
    },
    subscribeBars({ market, timeframe }, onBar, onStatus) {
      if (!bridge.isConnected() || cutoff() !== null) return () => {};
      return bridge.subscribeBars({ market, timeframe, limit: 1500 }, event => {
        if (cutoff() !== null) return;
        if (event.type === 'stream_status') onStatus?.(event.state);
        else if (event.meta.asOfMs === null) onBar(event.bar);
      });
    },
    async searchSymbols(query) {
      const entries = await searchSymbolsBridge(bridge, query);
      return entries.map(({ marketId, description, exchange, pricePrecision }) => ({
        symbol: marketId, description, exchange, type: 'crypto', pricePrecision,
      }));
    },
    subscribeQuotes(symbols, onQuotes) {
      if (!bridge.isConnected() || cutoff() !== null) return () => {};
      const markets: MarketRef[] = [];
      for (const symbol of new Set(symbols)) {
        try { markets.push(parseMarketId(symbol)); } catch { /* Ignore unsupported watchlist entries. */ }
      }
      const stop: (() => void)[] = [];
      for (let i = 0; i < markets.length; i += 64) {
        stop.push(bridge.subscribeQuotes({ markets: markets.slice(i, i + 64) }, quotes => {
          if (cutoff() !== null) return;
          onQuotes(quotes.map(({ marketId, timeMs, market: _, ...quote }) => ({
            ...quote, symbol: marketId, time: timeMs,
          })));
        }));
      }
      return () => stop.forEach(unsubscribe => unsubscribe());
    },
  };
}
