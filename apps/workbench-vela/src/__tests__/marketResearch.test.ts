import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseMarketId, TIMEFRAME_MS, type Bar } from '@tragent-janus/protocol';
import type { BridgeClient } from '../bridgeClient';
import { createHubFeed, watchEntries, type MarketMode } from '../hubFeed';
import { localFixture } from '../localFixture';
import { bandOf, distribution, instrumentDetails, researchMetrics, sessionGauge, withinBounds } from '../marketHubModel';
import { quoteValue, readWatchColumns } from '../watchExtras';

const day = TIMEFRAME_MS['1d'];
const market = parseMarketId('BINANCE:BTCUSDT');
const favorites = new Set(['BINANCE:BTCUSDT', 'BINANCE_PERP:BTCUSDT', 'OKX:BTC-USDT', 'OKX_PERP:BTC-USDT-SWAP']);
const catalog = watchEntries([], favorites);
const bridge = (rpc: unknown) => ({ rpc } as BridgeClient);
afterEach(() => vi.useRealTimers());

describe('market research', () => {
  it('restores distinct watch entries after their recent-market slot expires without accepting malformed ids', () => {
    const saved = new Set([...favorites, 'OKX:BTC', 'BINANCE:', 'OKX:BTC-USDT-SWAP', 'BINANCE_PERP:../../']);
    const pinned = { ...catalog[0]!, description: 'Bitcoin' };
    const entries = watchEntries([pinned], saved);
    expect(entries.map(x => x.marketId)).toEqual([...favorites]);
    expect(entries[0]).toBe(pinned);
  });

  it('loads four listing routes only on demand, shares concurrent work and isolates invalid responses', async () => {
    const rpc = vi.fn().mockResolvedValueOnce({ symbols: [catalog[0]] })
      .mockResolvedValueOnce({ symbols: [catalog[0]] })
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ symbols: [catalog[3]] });
    let mode: MarketMode = 'live';
    const feed = createHubFeed(bridge(rpc), () => mode);
    expect(rpc).not.toHaveBeenCalled();
    const request = feed.discover();
    expect(feed.discover()).toBe(request);
    expect(await request).toEqual({ entries: [catalog[0], catalog[3]], missing: ['Binance 永续', 'OKX 现货'] });
    expect(rpc).toHaveBeenCalledTimes(4);
    for (const [op, args] of rpc.mock.calls) {
      expect(op).toBe('search_symbols');
      expect(args).toMatchObject({ listed: true, limit: 3000 });
    }
    const late = feed.discover();
    feed.reset();
    mode = 'replay';
    await expect(late).rejects.toThrow();
    await expect(feed.discover()).rejects.toThrow();
    expect(rpc).toHaveBeenCalledTimes(8);
  });

  it('fences independent history with the main chart clock and rejects old responses', async () => {
    const at = Date.UTC(2025, 11, 31);
    let clock: number | null = at;
    const snapshot = await localFixture(market, '4h', 20, at);
    const rpc = vi.fn().mockResolvedValue(snapshot);
    const feed = createHubFeed(bridge(rpc), () => 'replay', () => clock);
    for (const cutoff of [at + 1, null, NaN, -1]) await expect(feed.getHistory(market, '4h', cutoff)).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
    expect(await feed.getHistory(market, '4h', at)).toEqual(snapshot);
    expect(rpc).toHaveBeenCalledWith('get_bars', { market, timeframe: '4h', asOfMs: at, limit: 240, includeUnclosed: false });
    await expect(feed.getHistory(market, '1m', at)).rejects.toThrow();
    await expect(feed.getHistory(catalog[3]!.market, '4h', at)).rejects.toThrow();
    const late = feed.getHistory(market, '4h', at);
    clock = at - day;
    await expect(late).rejects.toThrow();
    clock = null;
    await expect(feed.getHistory(market, '4h', at)).rejects.toThrow();
  });

  it('rejects future or still-forming bars even if the response claims the requested cutoff', async () => {
    const at = Date.UTC(2025, 11, 31);
    const snapshot = await localFixture(market, '1h', 3);
    snapshot.meta.asOfMs = at;
    const rpc = vi.fn().mockResolvedValue(snapshot);
    const feed = createHubFeed(bridge(rpc), () => 'live');
    await expect(feed.getHistory(market, '1h', at)).rejects.toThrow();
    snapshot.meta.asOfMs = at + day;
    snapshot.bars.at(-1)!.closed = false;
    await expect(feed.getHistory(market, '1h', at + day)).rejects.toThrow();
  });

  it('serves independent demo periods from deterministic local bars with no RPC', async () => {
    const rpc = vi.fn();
    const feed = createHubFeed(bridge(rpc), () => 'offline');
    const at = Date.UTC(2025, 11, 31, 23, 45);
    for (const frame of ['1m', '5m', '15m', '1h', '4h', '1d'] as const) {
      const snapshot = await feed.getHistory(market, frame, at);
      expect(snapshot.bars.at(-1)!.closeMs).toBeLessThanOrEqual(at);
      expect(snapshot.meta.timeframe).toBe(frame);
    }
    expect(rpc).not.toHaveBeenCalled();
  });

  it('combines field ranges and excludes missing metrics, including after row 12', async () => {
    const end = Date.UTC(2025, 11, 31);
    const stats = researchMetrics((await localFixture(market, '1d', 370)).bars, end);
    const selected = [...Array(20).fill(undefined), stats];
    const month = stats.month!;
    const ratio = stats.ratio!;
    expect(selected.filter(s => withinBounds(s, new Map([['month', [month, month]], ['ratio', [ratio, null]]])))).toEqual([stats]);
    expect(withinBounds(stats, new Map([['ratio', [ratio + 1, null]], ['month', [month, null]]]))).toBe(false);
    expect(withinBounds({ ...stats, year: null }, new Map([['year', [0, null]]]))).toBe(false);
  });

  it('uses the same exact band boundaries for counts and drilldown, excluding missing quotes', () => {
    const values = [-5, -2, -1, 0, 1, 2, 5, undefined, NaN, null];
    expect(values.map(bandOf)).toEqual([0, 1, 2, 3, 4, 5, 6, -1, -1, -1]);
    expect(distribution(values)).toEqual({ counts: [1, 1, 1, 1, 1, 1, 1], median: 0, n: 7 });
    expect(distribution([-1, 2]).median).toBe(.5);
  });

  it('uses complete UTC periods for instrument detail, 52 weeks and moving averages', () => {
    const end = Date.UTC(2025, 11, 31);
    const bars: Bar[] = Array.from({ length: 370 }, (_, i) => {
      const openMs = end + (i - 369) * day;
      return { openMs, closeMs: openMs + day, open: i + 1, close: i + 2, high: i + 3, low: i + 1, volume: 1, closed: true };
    });
    const details = instrumentDetails(bars, end);
    expect(details).toMatchObject({ low: 7, high: 372 });
    expect(details.averages[0]).toMatchObject({ sma: 369, slope: 1 });
    expect(details.periods.map(p => p.range)).toEqual([2, 8, 32]);
    bars[367]!.closed = false;
    const missing = instrumentDetails(bars, end);
    expect(missing.high).toBeNull();
    expect(missing.periods[2]!.change).toBeNull();
    expect(missing.averages[0]!.sma).toBeNull();
  });

  it('shares only the current UTC session and suspends the gauge during replay or across midnight', async () => {
    const snapshot = await localFixture(market, '1d', 2);
    const bar = snapshot.bars.at(-1)!;
    bar.closed = false;
    snapshot.meta.hasUnclosedTail = true;
    const rpc = vi.fn().mockResolvedValue(snapshot);
    let mode: MarketMode = 'live';
    const feed = createHubFeed(bridge(rpc), () => mode);
    vi.useFakeTimers().setSystemTime(bar.openMs + day / 2);
    const result = await Promise.all([feed.getSession(market), feed.getSession(market)]);
    expect(rpc).toHaveBeenCalledOnce();
    expect(result[0]?.bar).toEqual(bar);
    expect(sessionGauge(bar, Date.now())).toMatchObject({ elapsed: .5, remaining: 720 });
    expect(sessionGauge(bar, bar.closeMs)).toBeUndefined();
    vi.setSystemTime(bar.closeMs);
    expect(await feed.getSession(market)).toBeUndefined();
    mode = 'replay';
    expect(await feed.getSession(market)).toBeUndefined();
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('keeps watchlist column settings validated and sorts amplitude numerically', () => {
    const good = { columns: ['high', 'volume'], compact: true };
    expect(readWatchColumns(JSON.stringify(good))).toEqual(good);
    for (const bad of [['last', 'last'], ['__proto__', 'low'], ['last'], ['low', 'notAColumn']]) {
      expect(readWatchColumns(JSON.stringify({ columns: bad, compact: true })).columns).toEqual(['last', 'changePercent']);
    }
    expect(quoteValue(undefined, 'high')).toBeUndefined();
    expect(quoteValue({ market, marketId: catalog[0]!.marketId, last: 5, high: 6, low: 4, open: 5, timeMs: 1 }, 'amplitude')).toBe(40);
  });
});
