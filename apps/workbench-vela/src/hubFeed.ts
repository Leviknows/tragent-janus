import {
  BarSnapshotSchema, formatMarketId, parseMarketId, SymbolCatalogEntrySchema, TIMEFRAME_MS,
  type Bar, type BarSnapshot, type MarketQuote, type MarketRef, type SymbolCatalogEntry, type Timeframe,
} from '@tragent-janus/protocol';
import type { BridgeClient } from './bridgeClient';
import { localFixture } from './localFixture';

export type MarketMode = 'offline' | 'live' | 'replay' | 'disconnected';

export type HubFeed = ReturnType<typeof createHubFeed>;
export type Directory = { entries: SymbolCatalogEntry[]; missing: string[] };
const routes = [['binance', 'spot'], ['binance', 'perp'], ['okx', 'spot'], ['okx', 'perp']] as const;

const validListing = /^(?:BINANCE(?:_PERP)?:[A-Z0-9]{1,26}USDT|OKX:[A-Z0-9]{1,26}-USDT|OKX_PERP:[A-Z0-9]{1,26}-USDT-SWAP)$/;

// Favorites can outlive the short recently opened list. Reconstruct their
// identity only. This list is never passed to the automatic quote subscription.
export function watchEntries(catalog: readonly SymbolCatalogEntry[], favorites: ReadonlySet<string>) {
  const result = new Map(catalog.map(entry => [entry.marketId, entry]));
  for (const marketId of favorites) {
    if (result.has(marketId) || !validListing.test(marketId)) continue;
    const market = parseMarketId(marketId);
    result.set(marketId, {
      marketId, market, description: market.symbol, type: 'crypto',
      exchange: market.venue === 'binance' ? 'Binance' : 'OKX',
    });
  }
  return [...result.values()];
}

/** Only the Hub sees demo quotes. Never inject them into the live quote cache or alerts. */
export function createHubFeed(
  bridge: Pick<BridgeClient, 'rpc'>, getMode: () => MarketMode,
  getCutoff: () => number | null = () => null, demo = () => getMode() === 'offline',
) {
  let directory: Promise<Directory> | undefined;
  function discover() {
    if (getMode() !== 'live') return Promise.reject(new Error('连接后才能加载上市目录'));
    if (directory) return directory;
    const token = epoch;
    const task = Promise.allSettled(routes.map(async ([venue, marketType]) => {
      const result = await bridge.rpc('search_symbols', { listed: true, venue, marketType, limit: 3000 });
      const list = SymbolCatalogEntrySchema.array().min(1).max(3000).parse(
        result && typeof result === 'object' && 'symbols' in result ? result.symbols : null);
      if (list.some(item => item.market.venue !== venue || item.market.marketType !== marketType ||
        item.marketId !== formatMarketId(item.market) || !validListing.test(item.marketId))) throw new Error('上市目录与市场不符');
      return list;
    })).then(results => {
      if (token !== epoch || getMode() !== 'live') throw new Error('行情来源已变化');
      const entries: SymbolCatalogEntry[] = [], missing: string[] = [];
      results.forEach((result, i) => {
        const [venue, type] = routes[i]!;
        if (result.status === 'fulfilled') entries.push(...result.value);
        else missing.push((venue === 'okx' ? 'OKX' : 'Binance') + (type === 'spot' ? ' 现货' : ' 永续'));
      });
      return { entries, missing };
    }).finally(() => { if (directory === task) directory = undefined; });
    directory = task;
    return task;
  }

  async function getHistory(market: MarketRef, timeframe: Timeframe, asOfMs: number | null, limit = 240) {
    const mode = getMode(), token = epoch, replay = getCutoff();
    if (asOfMs != null && (!Number.isSafeInteger(asOfMs) || asOfMs < 0)) throw new Error('截止时间无效');
    if (mode === 'disconnected' || (mode === 'replay' && replay == null) ||
        (replay != null && (asOfMs == null || asOfMs > replay))) throw new Error('超过主图回放截止时间或行情已断开');
    const snapshot = demo()
      ? await localFixture(market, timeframe, asOfMs == null ? limit : 1500, asOfMs)
      : BarSnapshotSchema.parse(await bridge.rpc('get_bars', {
        market, timeframe, limit, asOfMs, includeUnclosed: asOfMs == null,
      }));
    if (token !== epoch || getMode() !== mode || getCutoff() !== replay) throw new Error('行情来源或回放时间已变化');
    const { meta, bars } = snapshot;
    if (meta.timeframe !== timeframe || formatMarketId(meta.market) !== formatMarketId(market) ||
        meta.asOfMs !== asOfMs || meta.barCount !== bars.length || bars.some((b, i) =>
          b.openMs % TIMEFRAME_MS[timeframe] !== 0 || b.closeMs - b.openMs !== TIMEFRAME_MS[timeframe] ||
          (i && b.openMs <= bars[i - 1]!.openMs) || (!b.closed && i !== bars.length - 1) ||
          (asOfMs != null && (!b.closed || b.closeMs > asOfMs)))) throw new Error('行情数据与所选周期或截止时间不符');
    return snapshot;
  }

  const sessions = new Map<string, { expires: number; data: Promise<BarSnapshot> }>();
  async function getSession(market: MarketRef) {
    const token = epoch, mode = getMode();
    if (mode !== 'live' && mode !== 'offline') return;
    const id = mode + formatMarketId(market);
    let hit = sessions.get(id);
    if (!hit || hit.expires <= Date.now()) {
      const data = getHistory(market, '1d', null, 2);
      hit = { expires: Date.now() + 15_000, data };
      sessions.set(id, hit);
      data.catch(() => { if (sessions.get(id) === hit) sessions.delete(id); });
      if (sessions.size > 64) sessions.delete(sessions.keys().next().value!);
    }
    const { bars, meta } = await hit.data;
    if (epoch !== token || getMode() !== mode) return;
    const last = bars.at(-1);
    if (last && Number.isFinite(new Date(meta.generatedAtMs).getTime()) &&
        (mode === 'offline' || (!last.closed && last.openMs <= Date.now() && last.closeMs > Date.now()))) {
      return { bar: last, at: meta.generatedAtMs, demo: mode === 'offline' };
    }
  }
  const cache = new Map<string, { expires: number; data: Promise<readonly Bar[]> }>();
  let epoch = 0;
  function reset() {
    epoch++;
    directory = undefined;
    sessions.clear();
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
  return { getDailyBars, demoQuotes, getHistory, getSession, discover, reset };
}
