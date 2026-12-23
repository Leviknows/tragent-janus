import { type Bar } from '@tragent-janus/protocol';
import { describe, expect, it } from 'vitest';
import { tpoProfile } from '../tpoProfile';

const hour = 3_600_000;
function candle(i: number, low: number, high = low, closed = true): Bar {
  return {
    openMs: i * hour, closeMs: (i + 1) * hour, closed,
    open: low, high, low, close: high, volume: i * 1_000,
  };
}

describe('time price opportunity profile', () => {
  it('uses only closed bars in the window and records time gaps without imputing prices', () => {
    const bars = [candle(0, 1), candle(1, 10, 13), candle(3, 11, 14), candle(4, 1, 1000, false)];
    const profile = tpoProfile(bars, '1h', 2, 4)!;
    expect(profile).toMatchObject({ gaps: 1, low: 10, high: 14, step: 1, open: 0, close: 3 });
    expect(profile.rows.map(row => row.periods)).toEqual([[0], [0, 1], [0, 1], [0, 1]]);
    expect(profile.area).toEqual({ poc: 1, from: 1, to: 3, included: 6, total: 7 });
    expect(profile).toMatchObject({ val: 11, vah: 14, poc: 11.5 });
    expect(tpoProfile(bars.slice(-1), '1h', 2, 4)).toBeNull();
  });

  it('resolves tied POCs by centrality then lower price and adds both sides on equal counts', () => {
    const tied = tpoProfile([candle(0, 0, 8)], '1h', 12, 8)!;
    expect(tied.area).toEqual({ poc: 3, from: 0, to: 6, included: 7, total: 8 });
    const equal = tpoProfile([candle(0, 0, 3), candle(1, 1)], '1h', 12, 3)!;
    expect(equal.area).toEqual({ poc: 1, from: 0, to: 2, included: 4, total: 4 });
  });

  it('handles empty price rows across gaps and a flat market', () => {
    const sparse = tpoProfile([candle(0, 0), candle(1, 10)], '1h', 12, 5)!;
    expect(sparse.rows.map(row => row.periods.length)).toEqual([1, 0, 0, 0, 1]);
    expect(sparse.area).toMatchObject({ from: 0, to: 4, included: 2 });
    const flat = tpoProfile([candle(0, 12), candle(1, 12)], '1h', 12, 32)!;
    expect(flat.rows).toEqual([{ low: 12, high: 12, mid: 12, periods: [0, 1] }]);
    expect(flat).toMatchObject({ val: 12, vah: 12, poc: 12, step: 0 });
  });

  it('assigns exact decimal edges to the upper row, with the highest price in range', () => {
    const bars = [candle(0, 0.1), candle(1, 0.3), candle(2, 0.5)];
    const profile = tpoProfile(bars, '1h', 12, 4)!;
    expect(profile.rows.map(row => row.periods)).toEqual([[0], [], [1], [2]]);
    expect(tpoProfile(bars.map(bar => ({ ...bar, volume: 0 })), '1h', 12, 4)).toEqual({
      ...profile, bars: bars.map(bar => ({ ...bar, volume: 0 })),
    });
  });
});
