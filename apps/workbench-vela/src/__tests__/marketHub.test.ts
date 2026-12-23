import { describe, expect, it } from 'vitest';
import {
  parseMarketId, TIMEFRAME_MS, type Bar, type MarketQuote, type SymbolCatalogEntry,
} from '@tragent-janus/protocol';
import { amplitude, breadth, closedPrices, correlation, dailySeries, marketRows } from '../marketHubModel';

const ids = ['BINANCE:BTCUSDT', 'BINANCE_PERP:BTCUSDT', 'OKX:BTC-USDT', 'OKX_PERP:BTC-USDT-SWAP', 'OKX:ETH-USDT'];
const catalog: SymbolCatalogEntry[] = ids.map(marketId => ({
  marketId, market: parseMarketId(marketId), description: marketId.includes('BTC') ? 'Bitcoin' : 'Ethereum',
  type: 'crypto', exchange: marketId.split(':')[0]!,
}));
const quotes = new Map<string, MarketQuote>();
[1.4, -0.8, 0, 2.5].forEach((changePercent, i) => {
  const { marketId, market } = catalog[i]!;
  quotes.set(marketId, { marketId, market, changePercent, open: 100, high: 110, low: 90, last: 100 + changePercent, timeMs: 1 });
});
const filter = { query: '', type: '', venue: '' };

describe('market hub', () => {
  it('keeps spot and perpetual listings separate when searching or filtering favorites', () => {
    const listed = marketRows(catalog, quotes, { ...filter, query: 'btc/usdt', type: 'perp' });
    expect(listed.map(x => x.marketId)).toEqual([ids[1], ids[3]]);
    const only = marketRows(catalog, quotes, {
      ...filter, query: 'bitcoin', venue: 'okx', favorites: new Set([ids[1]!, ids[2]!]),
    });
    expect(only).toEqual([catalog[2]]);
  });

  it('sorts changes numerically, keeping missing values last in both directions', () => {
    const sorted = (order: 'asc' | 'desc') => marketRows(catalog, quotes,
      { ...filter, sort: { key: 'changePercent', order } }).map(x => x.marketId);
    expect(sorted('desc')).toEqual([ids[3], ids[0], ids[2], ids[1], ids[4]]);
    expect(sorted('asc')).toEqual([ids[1], ids[2], ids[0], ids[3], ids[4]]);
    expect(catalog.map(x => x.marketId)).toEqual(ids);
  });

  it('excludes missing values from breadth and keeps percentage points in their original units', () => {
    expect(breadth(catalog, quotes)).toEqual({ count: 4, up: 2, flat: 1, down: 1, median: 0.7 });
    expect(breadth(catalog, new Map())).toEqual({ count: 0, up: 0, flat: 0, down: 0, median: null });
    expect(amplitude(quotes.get(ids[0]!))).toBe(20);
    expect(amplitude({ ...quotes.get(ids[1]!)!, open: 0 })).toBeUndefined();
  });
});

const day = TIMEFRAME_MS['1d'];
function bar(index: number, close: number, closed = true): Bar {
  return {
    openMs: index * day, closeMs: (index + 1) * day - 1, open: close, high: close, low: close,
    close, volume: 100, closed,
  };
}

describe('aligned UTC comparison', () => {
  it('uses only closed prices and computes running-peak drawdown', () => {
    const data = closedPrices([bar(1, 125), bar(0, 100), bar(2, 75), bar(3, 140), bar(4, 80, false)]);
    expect(data.size).toBe(4);
    const result = dailySeries(data, 3 * day, 3);
    expect(result.gain).toBeCloseTo(40);
    expect(result.drawdown).toBeCloseTo(-40);
    expect(result.gains[1]).toBeCloseTo(25);
  });

  it('does not bridge gaps, invent a new baseline, or return a stale end price', () => {
    const data = closedPrices([bar(1, 100), bar(3, 150), bar(4, 75)]);
    const gap = dailySeries(data, 4 * day, 3);
    expect(gap.gains).toEqual([0, null, 50, -25]);
    expect(gap.drawdown).toBeNull();
    expect(gap.returns).toEqual([null, null, -0.5]);
    expect(dailySeries(data, 4 * day, 4).gains).toEqual([null, null, null, null, null]);
    expect(dailySeries(data, 5 * day, 4).gain).toBeNull();
  });

  it('correlates only paired daily returns and rejects constant or short samples', () => {
    const result = correlation([1, null, 3, 2, 6], [-1, 12, -3, -2, null]);
    expect(result.n).toBe(3);
    expect(result.value).toBeCloseTo(-1);
    expect(correlation([1, 2], [2, 4]).value).toBeNull();
    expect(correlation([1, 1, 1], [2, 4, 6]).value).toBeNull();
  });
});
