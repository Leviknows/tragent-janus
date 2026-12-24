import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatMarketId, parseMarketId, SubscribeQuotesRequestSchema, type MarketQuote } from '@tragent-janus/protocol';
import type { BridgeClient } from '../bridgeClient';
import { watchEntries } from '../hubFeed';
import { breadth, marketRows, moveBucket } from '../marketHubModel';
import { createQuoteFeed } from '../quoteFeed';
import { quoteValue } from '../watchExtras';

const catalog = watchEntries([], new Set(['BINANCE:BTCUSDT']));
const alert = parseMarketId('BINANCE_PERP:BTCUSDT');
const spot = 'OKX:WLD-USDT', swap = 'OKX_PERP:WLD-USDT-SWAP';
function fixture() {
  vi.useFakeTimers();
  const streams: { ids: string[]; emit(quotes: MarketQuote[]): void; stop: ReturnType<typeof vi.fn> }[] = [];
  const subscribeQuotes: BridgeClient['subscribeQuotes'] = (request, emit) => {
    const { markets } = SubscribeQuotesRequestSchema.parse(request);
    const stop = vi.fn();
    streams.push({ ids: markets.map(formatMarketId), emit, stop });
    return stop;
  };
  const publish = vi.fn();
  const feed = createQuoteFeed({ bridge: { subscribeQuotes }, live: () => true, publish, onQuote: vi.fn(), onExpiry: vi.fn() });
  return { feed, streams, publish };
}
afterEach(() => vi.useRealTimers());

describe('live watchlist quotes', () => {
  it('quotes newly starred listings outside the recent catalog, sharing venue-specific prices with watchlist and Hub', () => {
    const { feed, streams, publish } = fixture();
    feed.sync(catalog, [alert]);
    const favorites = new Set([spot, swap, 'OKX:WLD', 'BINANCE_PERP:../../']);
    feed.sync(catalog, [alert], favorites);
    vi.advanceTimersByTime(5_000);
    expect(streams).toHaveLength(2);
    expect(streams[0]!.stop).not.toHaveBeenCalled();
    const extra = streams[1]!;
    expect(extra.ids.sort()).toEqual([spot, swap].sort());
    const batch = [spot, swap].map((marketId, i) => ({
      marketId, market: parseMarketId(marketId), last: 100 + i, changePercent: i ? 3 : -2, timeMs: 500,
    }));
    publish.mockClear();
    extra.emit(batch);
    expect(publish).toHaveBeenCalledOnce();
    expect(quoteValue(feed.quotes.get(spot), 'last')).toBe(100);
    const rows = marketRows(watchEntries(catalog, favorites), feed.quotes, {
      query: 'WLD', venue: 'okx', type: '', favorites, sort: { key: 'changePercent', order: 'desc' },
    });
    expect(rows.map(x => x.marketId)).toEqual([swap, spot]);
    expect(breadth(rows, feed.quotes)).toMatchObject({ count: 2, up: 1, down: 1 });
    expect(moveBucket(feed.quotes.get(swap)?.changePercent)).toBe('上涨');
    feed.sync(catalog, [alert], new Set([swap]));
    expect(extra.stop).toHaveBeenCalledOnce();
    extra.emit(batch.map(q => ({ ...q, timeMs: 600 })));
    expect([...feed.quotes.keys()]).toEqual([swap]);
    expect(feed.quotes.get(swap)?.timeMs).toBe(500);
    feed.clear();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps catalog and alerts subscribed once, coalesces rapid star edits and cancels on replay', () => {
    const { feed, streams } = fixture();
    feed.sync(catalog, [alert], new Set([spot]));
    const saved = new Set([catalog[0]!.marketId, formatMarketId(alert), swap]);
    feed.sync(catalog, [alert], saved);
    vi.advanceTimersByTime(5_000);
    feed.sync(catalog, [alert], new Set([...saved].reverse()));
    vi.advanceTimersByTime(30_000);
    expect(streams.map(x => x.ids)).toEqual([[catalog[0]!.marketId, formatMarketId(alert)], [swap]]);
    feed.clear();
    expect(streams.every(x => x.stop.mock.calls.length === 1)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('hands a starred market over to an alert without a duplicate subscription or an old stream overwrite', () => {
    const { feed, streams } = fixture();
    const market = parseMarketId(spot);
    const quote = { marketId: spot, market, last: 1, timeMs: 5 };
    feed.sync(catalog, [], new Set([spot]));
    vi.advanceTimersByTime(5_000);
    streams[1]!.emit([quote]);
    feed.sync(catalog, [market], new Set([spot]));
    feed.sync(catalog, [market], new Set());
    streams[1]!.emit([{ ...quote, last: 99, timeMs: 20 }]);
    vi.advanceTimersByTime(5_000);
    expect(streams.filter(x => !x.stop.mock.calls.length).map(x => x.ids)).toEqual([[catalog[0]!.marketId, spot]]);
    expect(feed.quotes.get(spot)).toEqual(quote);
    feed.clear();
  });

  it('preserves active alert phases and limits supplemental calls when the market is crowded', () => {
    const { feed, streams } = fixture();
    const alerts = Array.from({ length: 50 }, (_, i) => parseMarketId('BINANCE:A' + i + 'USDT'));
    const stars = new Set(Array.from({ length: 12 }, (_, i) => 'BINANCE:S' + i + 'USDT'));
    feed.sync(catalog, alerts, stars);
    vi.advanceTimersByTime(5_000);
    const seen = streams.flatMap(x => x.ids);
    expect(seen.filter(x => stars.has(x))).toHaveLength(2);
    expect(seen.filter(x => !stars.has(x))).toHaveLength(51);
    feed.clear();
    vi.advanceTimersByTime(5_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rotates large lists in bounded batches without restarting the catalog or allowing late writes', () => {
    const { feed, streams } = fixture();
    const stars = new Set(Array.from({ length: 83 }, (_, i) => 'BINANCE:T' + i + 'USDT'));
    feed.sync(catalog, [], stars);
    vi.advanceTimersByTime(50_000);
    const pages = streams.slice(1);
    expect(new Set(pages.flatMap(x => x.ids))).toEqual(stars);
    expect(pages.every(page => page.ids.length <= 10)).toBe(true);
    expect(streams[0]!.stop).not.toHaveBeenCalled();
    expect(pages.filter(x => !x.stop.mock.calls.length).length).toBeLessThanOrEqual(1);
    feed.clear();
    const first = pages[0]!.ids[0]!;
    pages[0]!.emit([{ marketId: first, market: parseMarketId(first), last: 2, timeMs: 9 }]);
    expect(feed.quotes.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
