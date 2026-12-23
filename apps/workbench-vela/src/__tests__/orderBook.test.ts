import { JanusServiceError, OrderBookSchema, type MarketRef, type OrderBook } from '@tragent-janus/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSamplePoller, depthLadder } from '../orderBookData';

const spot: MarketRef = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' };
const perp: MarketRef = { ...spot, marketType: 'perp' };

function pendingRead() {
  let resolve!: (value: OrderBook) => void;
  const promise = new Promise<OrderBook>(done => { resolve = done; });
  return { promise, resolve };
}

function book(market = spot): OrderBook {
  return {
    market, receivedAtMs: Date.now(), eventMs: null,
    bids: [['10.000', '1.000'], ['9.99', '2'], ['9.98', '12']],
    asks: [['10.02', '1'], ['10.03', '6'], ['10.04', '40']],
  };
}

it('accumulates nearest first, limits the ratio to visible depth and keeps exact prices for copy', () => {
  const data = depthLadder(book(), 2);
  expect(data.bids.map(row => row.total)).toEqual([1, 3]);
  expect(data.asks.map(row => row.total)).toEqual([7, 1]);
  expect(data.bids[0]?.price).toBe('10.000');
  expect(data.buyPercent).toBe(30);
  expect(data.max).toBe(7);
  expect(data.mid).toBeCloseTo(10.01);
  expect(data.spread).toBe(0.02);
});

describe('order book polling', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('only reads while visible and live, rejects late replies across market and replay changes', async () => {
    let active: MarketRef | null = null;
    const old = pendingRead();
    const next = pendingRead();
    const read = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const render = vi.fn();
    const refresh = createSamplePoller(() => active, read, OrderBookSchema.parse, render);
    refresh();
    expect(read).not.toHaveBeenCalled();
    active = spot;
    refresh();
    refresh();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(read).toHaveBeenCalledTimes(1);
    active = perp;
    refresh();
    old.resolve(book(spot));
    await vi.advanceTimersByTimeAsync(0);
    expect(render).toHaveBeenLastCalledWith('loading');
    active = null;
    refresh();
    next.resolve(book(perp));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(render).toHaveBeenLastCalledWith(null);
    expect(read).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears stalled quotes and rejects old exchange timestamps and mismatched markets', async () => {
    const render = vi.fn();
    const later = pendingRead();
    const first = book();
    const read = vi.fn().mockResolvedValueOnce(first).mockReturnValueOnce(later.promise)
      .mockResolvedValueOnce(book(perp));
    const refresh = createSamplePoller(() => spot, read, OrderBookSchema.parse, render);
    refresh();
    await vi.advanceTimersByTimeAsync(5_999);
    expect(render).toHaveBeenLastCalledWith(first);
    await vi.advanceTimersByTimeAsync(1);
    expect(render).toHaveBeenLastCalledWith('stale');
    later.resolve({ ...book(), eventMs: Date.now() - 11_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(render).toHaveBeenLastCalledWith('stale');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(render).toHaveBeenLastCalledWith('retrying');
  });

  it('backs off on throttling, then stops on an unsupported bridge', async () => {
    const render = vi.fn();
    const read = vi.fn().mockRejectedValueOnce(new JanusServiceError('RATE_LIMITED', 'Limited'))
      .mockRejectedValueOnce(new JanusServiceError('NOT_IMPLEMENTED_YET', 'Unavailable'));
    createSamplePoller(() => spot, read, OrderBookSchema.parse, render)();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(read).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenLastCalledWith('limited');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(render).toHaveBeenLastCalledWith('unavailable');
    expect(vi.getTimerCount()).toBe(0);
  });
});
