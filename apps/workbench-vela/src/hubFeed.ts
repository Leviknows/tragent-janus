import {
  BarSnapshotSchema, formatMarketId, type Bar, type MarketQuote, type MarketRef, type SymbolCatalogEntry,
} from '@tragent-janus/protocol';
import type { BridgeClient } from './bridgeClient';
import { localFixture } from './localFixture';

export type MarketMode = 'offline' | 'live' | 'replay' | 'disconnected';

/** Only the Hub sees demo quotes. Never inject them into the live quote cache or alerts. */
export function createHubFeed(bridge: BridgeClient, getMode: () => MarketMode) {
  const cache = new Map<string, { expires: number; data: Promise<readonly Bar[]> }>();
  let epoch = 0;
  function reset() {
    epoch++;
    cache.clear();
  }

  async function getDailyBars(market: MarketRef, extended = false): Promise<readonly Bar[]> {
    const mode = getMode();
    if (mode !== 'offline' && mode !== 'live') return [];
    const request = epoch;
    const id = formatMarketId(market);
    const key = mode + ':' + id + (extended ? ':extended' : '');
    const limit = extended ? 370 : 100;
    let hit = cache.get(key);
    if (!extended) {
      const longer = cache.get(key + ':extended');
      if (longer && longer.expires > Date.now()) hit = longer;
    }
    if (!hit || hit.expires <= Date.now()) {
      const data = (async () => {
        const snapshot = mode === 'offline'
          ? await localFixture(market, '1d', limit)
          : BarSnapshotSchema.parse(await bridge.rpc('get_bars', {
            market, timeframe: '1d', limit, includeUnclosed: false,
          }));
        if (snapshot.meta.timeframe !== '1d' || formatMarketId(snapshot.meta.market) !== id ||
            snapshot.meta.asOfMs !== null) throw new Error('日线与请求不匹配');
        return snapshot.bars.filter(bar => bar.closed);
      })();
      hit = { data, expires: Date.now() + 60_000 };
      cache.set(key, hit);
      data.catch(() => { if (cache.get(key) === hit) cache.delete(key); });
    }
    const bars = await hit.data;
    return epoch === request && mode === getMode() ? bars : [];
  }

  async function demoQuotes(catalog: readonly SymbolCatalogEntry[]) {
    if (getMode() !== 'offline') return;
    const request = epoch;
    const quotes = new Map<string, MarketQuote>();
    await Promise.all(catalog.map(async ({ marketId, market }) => {
      const bar = (await getDailyBars(market)).at(-1);
      if (!bar) return;
      const { open, high, low, close: last, volume, closeMs: timeMs } = bar;
      quotes.set(marketId, {
        marketId, market, last, open, high, low, volume, timeMs,
        change: last - open, changePercent: (last / open - 1) * 100,
      });
    }));
    if (epoch === request && getMode() === 'offline') return quotes;
  }
  return { getDailyBars, demoQuotes, reset };
}
