import { describe, expect, it, vi } from 'vitest';
import {
  parseMarketId, TIMEFRAME_MS, type Bar, type MarketQuote, type SymbolCatalogEntry,
} from '@tragent-janus/protocol';
import type { BridgeClient } from '../bridgeClient';
import { createHubFeed, type MarketMode } from '../hubFeed';
import { localFixture } from '../localFixture';
import {
  amplitude, breadth, closedPrices, columnIds, correlation, dailySeries, equalWeightFiveDays, marketRows, moveBucket,
  periodDays, ranks, readColumns, researchMetrics, turnover, turnoverDetail,
} from '../marketHubModel';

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

describe('research metrics', () => {
  it('prefers reported turnover including zero and labels base-volume estimates on USDT swaps', () => {
    for (const id of ids.slice(0, 3)) {
      const quote = { ...quotes.get(id)!, volume: 100, baseVolume: 100, quoteVolume: 9100.42 };
      expect(turnoverDetail(quote)).toEqual({ value: 9100.42, estimated: false });
      expect(turnoverDetail({ ...quote, quoteVolume: 0 })).toEqual({ value: 0, estimated: false });
      expect(turnoverDetail({ ...quote, quoteVolume: undefined })).toEqual({ value: 100 * quote.last, estimated: true });
    }
    const swap = { ...quotes.get(ids[3]!)!, volume: 2000, baseVolume: 4 };
    expect(turnoverDetail(swap)).toEqual({ value: 4 * swap.last, estimated: true });
    expect(turnoverDetail({ ...swap, baseVolume: undefined })).toBeUndefined();
    expect(turnoverDetail({ ...swap, baseVolume: Infinity })).toBeUndefined();
    expect(turnoverDetail({ ...swap, quoteVolume: 99, market: parseMarketId('OKX_PERP:BTC-USD-SWAP') })).toBeUndefined();
  });

  it('weights only comparable USDT turnover, without interpreting swap contracts as base assets', () => {
    const withVolume = (i: number) => ({ ...quotes.get(ids[i]!)!, volume: 10 });
    expect(turnover(withVolume(0))).toBeCloseTo(1014);
    expect(turnover(withVolume(1))).toBeCloseTo(992);
    expect(turnover(withVolume(2))).toBeCloseTo(1000);
    expect(turnover(withVolume(3))).toBeUndefined();
    expect(turnover({ ...withVolume(0), market: parseMarketId('BINANCE:ETHBTC') })).toBeUndefined();
    expect(turnover(quotes.get(ids[0]!))).toBeUndefined();
    expect([null, -1, 0, 1].map(move => moveBucket(move ?? undefined))).toEqual(['暂无报价', '下跌', '平盘', '上涨']);
  });

  it('keeps a valid column order, removes duplicates and rejects arbitrary keys', () => {
    expect(readColumns(['year', 2, 'constructor', 'spark', 'year', 'ratio'])).toEqual(['year', 'spark', 'ratio']);
    expect(readColumns([])).toEqual(columnIds);
    expect(readColumns('ratio')).toEqual(columnIds);
  });

  it('aligns calendar windows across leap days and last day of year', () => {
    expect(periodDays(Date.UTC(2024, 1, 29), 'year')).toBe(366);
    expect(periodDays(Date.UTC(2024, 7, 31), 'half')).toBe(184);
    expect(periodDays(Date.UTC(2024, 11, 31), 'ytd')).toBe(366);
    expect(periodDays(Date.UTC(2025, 0, 1), 'ytd')).toBe(1);
  });

  it('does not include the latest volume in its baseline or an unfinished candle in any metric', () => {
    const bars = Array.from({ length: 370 }, (_, i) => bar(i, 100));
    bars[355]!.high = 125;
    bars[369]!.volume = 180;
    const data = researchMetrics([...bars, bar(370, 700, false)], 369 * day);
    expect(data.ratio).toBeCloseTo(1.8);
    expect(data.highGap).toBeCloseTo(-20);
    expect(data.drawdown).toBe(0);
    expect(data.spark).toHaveLength(31);
    expect(data.year).toBe(0);
    const missing = researchMetrics(bars.filter((_, i) => i !== 355), 369 * day);
    expect(missing.ratio).toBeNull();
    expect(missing.highGap).toBeNull();
    expect(missing.spark).toEqual([]);
    expect(missing.drawdown).toBeNull();
    const stale = researchMetrics(bars, 370 * day);
    expect(stale.ratio).toBeNull();
    expect(stale.year).toBeNull();
  });

  it('compounds equal-weight daily moves only for complete paths', () => {
    const basket = equalWeightFiveDays([[.1, .2, 0, 0, 0], [.3, 0, 0, 0, 0], [1, 1, 1, 1, null]]);
    expect(basket.count).toBe(2);
    expect(basket.gain).toBeCloseTo(32);
    expect(equalWeightFiveDays([[1]])).toEqual({ count: 0, gain: null });
  });

  it('ranks ties together, without treating ties or dates with incomplete quotes as wins', () => {
    const result = ranks([{ gains: [0, 5, 3, 4, 3] }, { gains: [0, 4, 3, null, 3] }]);
    expect(result).toEqual([{ rank: 1, leads: 1, samples: 3 }, { rank: 1, leads: 0, samples: 3 }]);
    expect(ranks([{ gains: [0, 1] }, { gains: [0, null] }])[0]?.rank).toBeNull();
  });

  it('expands a preview on demand and shares the long history, including after a replay reset', async () => {
    const market = catalog[0]!.market;
    const rpc = vi.fn().mockResolvedValue(await localFixture(market, '1d', 370));
    let mode: MarketMode = 'live';
    const feed = createHubFeed({ rpc } as unknown as BridgeClient, () => mode);
    await feed.getDailyBars(market);
    const first = feed.getDailyBars(market, true);
    const second = feed.getDailyBars(market, true);
    await feed.getDailyBars(market);
    expect(await first).toBe(await second);
    expect(rpc.mock.calls.map(call => call[1].limit)).toEqual([100, 370]);
    const late = feed.getDailyBars(market, true);
    feed.reset();
    mode = 'replay';
    expect(await late).toEqual([]);
    expect(await feed.getDailyBars(market, true)).toEqual([]);
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});
