import { describe, expect, it, vi } from 'vitest';
import { createMarketCore } from '../index.js';

const now = () => 1_700_000_001_000;
const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;
const levels = {
  bids: [['100.0000', '2.2300'], ['99.9', '0.001']],
  asks: [['100.01', '0.030'], ['100.1', '1']],
};

describe('public recent trades', () => {
  const trade = { id: 9, time: now() - 10, price: '100.0', qty: '0.10', isBuyerMaker: true };
  it.each([
    ['binance', 'spot', 'https://api.binance.com/api/v3/trades?symbol=BTCUSDT&limit=100'],
    ['binance', 'perp', 'https://fapi.binance.com/fapi/v1/trades?symbol=BTCUSDT&limit=100'],
    ['okx', 'spot', 'https://www.okx.com/api/v5/market/trades?instId=BTC-USDT&limit=100'],
    ['okx', 'perp', 'https://www.okx.com/api/v5/market/trades?instId=BTC-USDT-SWAP&limit=100'],
  ] as const)('maps %s %s taker sides and deduplicates overlapping IDs', async (venue, marketType, url) => {
    const ref = { ...market, venue, marketType };
    const instId = marketType === 'perp' ? 'BTC-USDT-SWAP' : 'BTC-USDT';
    const row = { instId, side: 'sell', tradeId: '9', ts: String(trade.time), px: trade.price, sz: trade.qty };
    const payload = venue === 'okx'
      ? { code: '0', data: [row, { ...row, tradeId: '10', side: 'buy' }, row] }
      : [trade, { ...trade, id: 10, isBuyerMaker: false }, trade];
    const fetchImpl = vi.fn(async () => Response.json(payload));
    const core = createMarketCore({ now, fetchImpl });
    const sample = await core.getRecentTrades({ market: ref });
    expect(fetchImpl).toHaveBeenCalledWith(url, { signal: expect.any(AbortSignal), redirect: 'error' });
    expect(sample).toEqual({ market: ref, receivedAtMs: now(), trades: [
      { id: '10', timeMs: trade.time, price: trade.price, size: trade.qty, side: 'buy' },
      { id: '9', timeMs: trade.time, price: trade.price, size: trade.qty, side: 'sell' },
    ] });
    await core.close();
  });

  it('rejects malformed sizes, ambiguous sides and IDs, future timestamps and mixed venues', async () => {
    for (const payload of [[{ ...trade, qty: '0' }], [{ ...trade, isBuyerMaker: 'false' }],
      [{ ...trade, id: 2 ** 54 }], [trade, { ...trade, price: '100.1' }],
      [{ ...trade, time: now() + 6000 }], Array(101).fill(trade),
      { code: '0', data: [{ instId: 'ETH-USDT', tradeId: '1', ts: String(now()), px: '1', sz: '2', side: 'buy' }] },
    ]) {
      const core = createMarketCore({ now, fetchImpl: async () => Response.json(payload) });
      await expect(core.getRecentTrades({ market: Array.isArray(payload) ? market : { ...market, venue: 'okx' } }))
        .rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
      await core.close();
    }
  });
});

describe('public order book', () => {
  it.each([
    ['binance', 'spot', 'https://api.binance.com/api/v3/depth?symbol=BTCUSDT&limit=20'],
    ['binance', 'perp', 'https://fapi.binance.com/fapi/v1/depth?symbol=BTCUSDT&limit=20'],
    ['okx', 'spot', 'https://www.okx.com/api/v5/market/books?instId=BTC-USDT&sz=20'],
    ['okx', 'perp', 'https://www.okx.com/api/v5/market/books?instId=BTC-USDT-SWAP&sz=20'],
  ] as const)('normalizes %s %s depth without losing decimals or conflating clocks', async (venue, marketType, url) => {
    const ref = { ...market, venue, marketType };
    const eventMs = now() - 200;
    const withCount = (row: string[]) => [...row, '0', '3'];
    const payload = venue === 'okx'
      ? { code: '0', data: [{ ts: String(eventMs), bids: levels.bids.map(withCount), asks: levels.asks.map(withCount) }] }
      : { ...levels, lastUpdateId: 101, E: marketType === 'perp' ? eventMs : undefined };
    const fetchImpl = vi.fn(async () => Response.json(payload));
    const core = createMarketCore({ now, fetchImpl });
    const calls = await Promise.all([core.getOrderBook({ market: ref }), core.getOrderBook({ market: ref })]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledWith(url, { signal: expect.any(AbortSignal), redirect: 'error' });
    for (const book of calls) expect(book).toEqual({
      ...levels, market: ref, receivedAtMs: now(),
      eventMs: venue === 'binance' && marketType === 'spot' ? null : eventMs,
    });
    await core.close();
    await expect(core.getOrderBook({ market: ref })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  });

  it('rejects malformed, crossed, duplicate, oversized and out-of-order levels', async () => {
    for (const bids of [[], [['0', '1']], [['100', '0']], [['10', '1e-2']], [['101', '1']],
      [['99', '1'], ['99', '2']], [...levels.bids].reverse(),
      Array.from({ length: 21 }, (_, i) => [String(99 - i), '1'])]) {
      const core = createMarketCore({ fetchImpl: async () => Response.json({ ...levels, bids }) });
      await expect(core.getOrderBook({ market })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
      await core.close();
    }
  });

  it('reserves capacity for chart data and observes the existing venue cooldown', async () => {
    const fetchImpl = vi.fn(async () => Response.json(levels));
    const core = createMarketCore({ now, fetchImpl, rateLimits: { binance: { capacity: 6, refillRate: 0 } } });
    await core.getOrderBook({ market });
    await core.getOrderBook({ market });
    await expect(core.getOrderBook({ market })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '3' } }));
    const okx = { ...market, venue: 'okx' } as const;
    for (let i = 0; i < 2; i++) {
      await expect(core.getOrderBook({ market: okx })).rejects.toMatchObject({
        code: 'RATE_LIMITED', details: { retryAfterMs: 3000 },
      });
    }
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    await core.close();
  });
});

describe('public perpetual mark prices', () => {
  it.each(['okx', 'binance'] as const)('reads a validated %s mark and rejects cross-instrument data', async venue => {
    const ref = { ...market, venue, marketType: 'perp' as const };
    let wrong = false;
    const fetchImpl = vi.fn(async () => Response.json(venue === 'okx'
      ? { code: '0', data: [{ instId: wrong ? 'XYZ' : 'BTC-USDT-SWAP', ts: String(now()), markPx: '105.5' }] }
      : { symbol: wrong ? 'XYZ' : 'BTCUSDT', time: now(), markPrice: '105.5' }));
    const core = createMarketCore({ now, fetchImpl });
    await expect(core.getMarkPrice({ market })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await core.getMarkPrice({ market: ref })).toMatchObject({ market: ref, last: 105.5, timeMs: now() });
    wrong = true;
    await expect(core.getMarkPrice({ market: ref })).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
    await core.close();
  });
});
