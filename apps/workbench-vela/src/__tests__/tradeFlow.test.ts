import { RecentTradesSchema } from '@tragent-janus/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createSamplePoller } from '../orderBookData';
import { tradeFootprint } from '../tradeFlowData';

const market = { venue: 'okx', marketType: 'perp', symbol: 'BTC-USDT-SWAP' } as const;
const trade = { id: '9007199254740993', price: '10.00', side: 'buy', size: '0.2', timeMs: 100 };
const trades = [
  trade, { ...trade, id: '4', price: '10.0', size: '0.1' },
  { ...trade, id: '3', price: '10', side: 'sell', size: '0.3' },
  { ...trade, id: '2', price: '11', size: '0.5' },
  { ...trade, id: '5', price: '15', size: '5', timeMs: 90 }, trade,
];

describe('recent trade footprint', () => {
  it('uses the newest unique prints, normalizes price precision and sums quantities exactly', () => {
    const sample = RecentTradesSchema.parse({ market, receivedAtMs: 200, trades });
    expect(sample.trades.map(t => t.id)).toEqual([trade.id, '4', '3', '2', '5']);
    expect(tradeFootprint(sample.trades, 4)).toMatchObject({
      buy: 0.8, sell: 0.3, delta: 0.5, poc: '10', peak: 0.6,
      rows: [{ price: '11', buy: 0.5, sell: 0, delta: 0.5 }, { price: '10', buy: 0.3, sell: 0.3, delta: 0 }],
    });
    expect(tradeFootprint(sample.trades, 50)?.poc).toBe('15');
    expect(tradeFootprint([], 25)).toBeNull();
  });

  it('shows a freshly fetched quiet market, rejects older samples and stops on replay', async () => {
    vi.useFakeTimers();
    try {
      const render = vi.fn();
      let live = true;
      const read = vi.fn().mockResolvedValueOnce({ market, receivedAtMs: Date.now(), trades })
        .mockResolvedValueOnce({ market, receivedAtMs: Date.now() + 3000, trades: [{ ...trade, timeMs: 99 }] });
      const refresh = createSamplePoller(() => live ? market : null, read, RecentTradesSchema.parse, render);
      refresh();
      await vi.advanceTimersByTimeAsync(2999);
      expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ market }));
      await vi.advanceTimersByTimeAsync(1);
      expect(render).toHaveBeenLastCalledWith('stale');
      live = false;
      refresh();
      expect(render).toHaveBeenLastCalledWith(null);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
