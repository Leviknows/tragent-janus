import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatMarketId, type MarketQuote, type MarketRef, type SymbolCatalogEntry } from '@tragent-janus/protocol';
import { createHubFeed, type MarketMode } from '../hubFeed';
import { localFixture } from '../localFixture';
import { alertSchema, crossed, workspaceSchema } from '../localTools';
import { createQuoteFeed, quoteBatches, quoteUniverse } from '../quoteFeed';
import type { BridgeClient } from '../bridgeClient';

const market: MarketRef = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' };
const perp: MarketRef = { ...market, marketType: 'perp' };
const entry: SymbolCatalogEntry = {
  market, marketId: formatMarketId(market), type: 'crypto', exchange: 'Binance', description: 'Bitcoin',
};
const quote = (last: number, timeMs: number, pair = market): MarketQuote =>
  ({ marketId: formatMarketId(pair), market: pair, timeMs, last });
const rule = alertSchema.parse({ market, direction: 'up', target: 100, status: 'active', created: 2000 });

afterEach(() => { vi.useRealTimers(); });

describe('local alerts and subscriptions', () => {
  it('requires a transition, respects direction and disarms a fired rule', () => {
    const low = quote(99, 3000);
    const high = quote(100, 8000);
    expect(crossed(rule, low, high, 8000)).toBe(true);
    expect(crossed(rule, quote(100, 3000), quote(101, 8000), 8000)).toBe(false);
    expect(crossed({ ...rule, status: 'fired' }, low, high, 8000)).toBe(false);
    expect(crossed({ ...rule, direction: 'both' }, quote(101, 3000), high, 8000)).toBe(true);
    expect(crossed({ ...rule, direction: 'down' }, low, high, 8000)).toBe(false);
  });

  it('ignores inactive, cross-listing, stale, delayed and pre-creation samples', () => {
    const low = quote(99, 3000);
    const high = quote(101, 8000);
    expect(crossed({ ...rule, status: 'paused' }, low, high, 8000)).toBe(false);
    expect(crossed(rule, undefined, high, 8000)).toBe(false);
    expect(crossed(rule, low, high, 25000)).toBe(false);
    expect(crossed(rule, low, quote(101, 20000), 20000)).toBe(false);
    expect(crossed(rule, quote(99, 1000), high, 8000)).toBe(false);
    expect(crossed(rule, quote(99, 3000, perp), quote(101, 8000, perp), 8000)).toBe(false);
    expect(crossed(rule, low, quote(101, 3000), 8000)).toBe(false);
  });

  it('stages crowded subscription groups and cancels delayed phases on replay', () => {
    vi.useFakeTimers();
    const extras = Array.from({ length: 50 }, (_, i) => ({ ...market, symbol: 'ALERT' + i + 'USDT' }));
    const primary = Array.from({ length: 28 }, (_, i) => {
      const m = { ...market, symbol: 'WATCH' + i + 'USDT' };
      return { ...entry, market: m, marketId: formatMarketId(m) };
    });
    const catalog = [...primary, ...primary.slice(0, 11).map(e => {
      const m: MarketRef = { ...e.market, venue: 'okx' };
      return { ...e, market: m, marketId: formatMarketId(m) };
    })];
    const batches = quoteBatches(catalog, extras);
    expect(batches).toHaveLength(4);
    expect(batches.flat()).toHaveLength(89);
    expect(batches.every(b => b.length <= 64)).toBe(true);
    expect(batches.slice(0, 3).every(b => b.filter(m => m.venue === 'binance').length <= 17)).toBe(true);
    expect(batches[3]?.some(m => m.symbol.startsWith('ALERT'))).toBe(false);
    const stop = vi.fn();
    const bridge = { subscribeQuotes: vi.fn<BridgeClient['subscribeQuotes']>(() => stop) };
    const feed = createQuoteFeed({ bridge, live: () => true, publish: vi.fn(), onQuote: vi.fn(), onExpiry: vi.fn() });
    feed.sync(catalog, extras);
    vi.advanceTimersByTime(1_249);
    expect(bridge.subscribeQuotes).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(bridge.subscribeQuotes).toHaveBeenCalledTimes(2);
    feed.clear();
    vi.advanceTimersByTime(5_000);
    expect(bridge.subscribeQuotes).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains alerts outside the recent list without duplicates and unsubscribes on replay', () => {
    vi.useFakeTimers();
    let live = true;
    let emit!: (quotes: MarketQuote[]) => void;
    const stop = vi.fn();
    const bridge = { subscribeQuotes: vi.fn<BridgeClient['subscribeQuotes']>((_, cb) => { emit = cb; return stop; }) };
    const onQuote = vi.fn();
    const feed = createQuoteFeed({ bridge, live: () => live, publish: vi.fn(), onQuote, onExpiry: vi.fn() });
    expect(quoteUniverse([entry], [market, perp]).size).toBe(2);
    feed.sync([entry], [perp]);
    feed.sync([entry], [market, perp]);
    expect(bridge.subscribeQuotes).toHaveBeenCalledOnce();
    expect(bridge.subscribeQuotes.mock.calls[0]![0].markets).toEqual([market, perp]);
    emit([quote(81, 100), quote(80, 90)]);
    expect(feed.quotes.get(entry.marketId)?.last).toBe(81);
    vi.advanceTimersByTime(60_000);
    expect(feed.quotes.size).toBe(0);
    emit([quote(90, 110)]);
    live = false;
    feed.sync([entry], []);
    emit([quote(100, 120)]);
    expect(feed.quotes.size).toBe(0);
    expect(onQuote).toHaveBeenCalledTimes(2);
    expect(stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('market history and workspaces', () => {
  it('shares same-market requests and discards results arriving after a replay transition', async () => {
    let mode: MarketMode = 'live';
    const snapshot = await localFixture(market, '1d', 100);
    const rpc = vi.fn().mockResolvedValue(snapshot);
    const feed = createHubFeed({ rpc } as unknown as BridgeClient, () => mode);
    const result = feed.getDailyBars(market);
    const other = feed.getDailyBars(market);
    mode = 'replay';
    feed.reset();
    expect(await result).toEqual([]);
    expect(await other).toEqual([]);
    expect(await feed.getDailyBars(market)).toEqual([]);
    expect(rpc).toHaveBeenCalledOnce();
    mode = 'live';
    expect(await feed.getDailyBars(market)).toHaveLength(100);
    await expect(feed.getDailyBars(perp)).rejects.toThrow();
  });

  it('derives only explicitly offline demo quotes and never contacts the bridge', async () => {
    const rpc = vi.fn();
    let mode: MarketMode = 'offline';
    const feed = createHubFeed({ rpc } as unknown as BridgeClient, () => mode);
    const demo = await feed.demoQuotes([entry]);
    expect(demo?.get(entry.marketId)?.last).toBe((await feed.getDailyBars(market)).at(-1)?.close);
    mode = 'disconnected';
    expect(await feed.demoQuotes([entry])).toBeUndefined();
    expect(await feed.getDailyBars(market)).toEqual([]);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('saves only named layout, market, studies, sync and theme fields', () => {
    const preset = {
      name: 'Research', market, timeframe: '1h', theme: 'dark', layout: '1x2',
      sync: { crosshair: true, symbol: false, interval: false, drawings: false, time: false },
      indicators: [{ kind: 'rsi' }], natives: [{ type: 'moving-average', inputs: { length: 20 } }],
    };
    expect(workspaceSchema.parse({ ...preset, token: 'ignored', drawings: [{}], asOfMs: 100 })).toEqual(preset);
    expect(workspaceSchema.safeParse({ ...preset, layout: 'custom' }).success).toBe(false);
    expect(workspaceSchema.safeParse({ ...preset, natives: [{ type: 'janus.canonical.overlay', inputs: {} }] }).success).toBe(false);
  });
});
