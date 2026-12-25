import { describe, expect, it } from 'vitest';
import { barOpen, shiftBar, TimeframeSchema, type Bar } from '@tragent-janus/protocol';
import { aggregateBars, aggregation } from '../intervals.js';
import { detectGaps, truncateBarsForRequest } from '../snapshot.js';
import { createExchangeFetcher, okxInterval } from '../exchanges.js';

const feb = Date.UTC(2024, 1, 1);
function candle(openMs: number, closeMs: number, close = 2): Bar {
  return { openMs, closeMs, open: 2, high: close + 1, low: 1, close, closed: true, volume: 2 };
}

describe('Vela calendar and composite candles', () => {
  it('aligns weeks to Monday and months to the calendar, including leap years', () => {
    expect(TimeframeSchema.options).toHaveLength(16);
    expect(barOpen(feb, '1w')).toBe(Date.UTC(2024, 0, 29));
    const march = Date.UTC(2024, 2, 1);
    expect(barOpen(march - 1, '1M')).toBe(feb);
    expect(shiftBar(feb, '1M')).toBe(march);
    expect(shiftBar(march, '1M', -1)).toBe(feb);
    const bars = [candle(feb, march), candle(Date.UTC(2024, 4), Date.UTC(2024, 5))];
    expect(detectGaps(bars, '1M')).toEqual([{ fromMs: march, toMs: Date.UTC(2024, 3), missingBars: 2 }]);
    const replay = (asOfMs: number) => truncateBarsForRequest(bars, '1M', { asOfMs, limit: 2, includeUnclosed: true }, march);
    expect(replay(march - 1)).toHaveLength(0);
    expect(replay(march)).toEqual([bars[0]]);
  });

  it('uses native exchange intervals where possible and keeps month distinct from minute', () => {
    expect(okxInterval('1M')).toBe('1Mutc');
    expect(okxInterval('1m')).toBe('1m');
    expect(okxInterval('1w')).toBe('1Wutc');
    expect(aggregation('binance', '8h')).toBeUndefined();
    expect(aggregation('okx', '8h')).toEqual({ source: '4h', count: 2 });
    expect(aggregation('binance', '3h')).toEqual({ source: '1h', count: 3 });
  });

  it.each([100, 300])('pages OKX sub-bars at a %i-row cap and never fetches past a replay boundary', async cap => {
    const step = 900_000;
    const end = shiftBar(feb, '45m', 120);
    const requests: number[] = [];
    const fetchImpl = async (input: string) => {
      const url = new URL(input);
      expect(url.searchParams.get('bar')).toBe('15m');
      const after = Number(url.searchParams.get('after'));
      requests.push(after);
      const n = Math.min(cap, Number(url.searchParams.get('limit')));
      const data = Array.from({ length: n }, (_, i) => [after - step * (i + 1), '2', '3', '1', '2', '4', '0', '0', '1']);
      return Response.json({ code: '0', data });
    };
    const now = () => Date.UTC(2025, 1);
    const fetchBars = createExchangeFetcher({ fetchImpl, now });
    const bars = await fetchBars({
      market: { venue: 'okx', marketType: 'spot', symbol: 'BTC-USDT' },
      timeframe: '45m', asOfMs: end + step * 2, limit: 120, includeUnclosed: true,
    });
    expect(requests[0]).toBe(end);
    expect(requests).toHaveLength(Math.ceil(360 / cap));
    expect(bars).toHaveLength(120);
    expect(bars[0]?.openMs).toBe(feb);
    expect(bars.at(-1)).toMatchObject({ closeMs: end, volume: 12, closed: true });
  });

  it('reads through the last sub-bar when toMs selects an aggregate open', async () => {
    const step = 3_600_000;
    const fetchBars = createExchangeFetcher({
      now: () => Date.UTC(2025, 1),
      fetchImpl: async input => {
        const url = new URL(input);
        expect(url.searchParams.get('interval')).toBe('1h');
        expect(Number(url.searchParams.get('endTime'))).toBe(feb + 3 * step - 1);
        return Response.json([0, 1, 2].map(i => [feb + step * i, '3', '6', '1', 3 + i, '2']));
      },
    });
    const bars = await fetchBars({
      market: { venue: 'binance', marketType: 'perp', symbol: 'BTCUSDT' },
      timeframe: '3h', fromMs: feb, toMs: feb, includeUnclosed: true, limit: 1,
    });
    expect(bars).toEqual([{ openMs: feb, closeMs: feb + 3 * step, open: 3, high: 6, low: 1, close: 5, volume: 6, closed: true }]);
  });

  it('rejects incomplete historical buckets and keeps only a contiguous live tail', () => {
    const bars = [0, 1, 2, 3].map(i => candle(shiftBar(feb, '15m', i), shiftBar(feb, '15m', i + 1), 2 + i));
    const end = bars[2]!.closeMs;
    expect(aggregateBars(bars, '45m', end - 1)[0]).toMatchObject({ openMs: feb, closeMs: end, close: 4, volume: 6, closed: false });
    expect(aggregateBars(bars, '45m', end)).toEqual([
      { ...bars[0], closeMs: end, close: 4, high: 5, volume: 6 },
      { ...bars[3], closeMs: shiftBar(end, '45m'), closed: false },
    ]);
    expect(aggregateBars([bars[0]!, bars[2]!], '45m', end)).toEqual([]);
    expect(aggregateBars(bars.slice(1, 3), '45m', end)).toEqual([]);
  });
});
