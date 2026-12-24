import { expect, it, vi } from 'vitest';
import { createMarketCore } from '../core.js';
import { CURATED_SYMBOLS } from '../catalog.js';

const routes = [
  ['binance', 'spot', 'BINANCE:TESTUSDT', 'api.binance.com'],
  ['binance', 'perp', 'BINANCE_PERP:TESTUSDT', 'fapi.binance.com'],
  ['okx', 'spot', 'OKX:TEST-USDT', 'www.okx.com'],
  ['okx', 'perp', 'OKX_PERP:TEST-USDT-SWAP', 'www.okx.com'],
] as const;
const request = { query: '', limit: 3000, listed: true, venue: 'binance', marketType: 'spot' } as const;
const symbol = {
  symbol: 'TESTUSDT', baseAsset: 'TEST', quoteAsset: 'USDT', status: 'TRADING', isSpotTradingAllowed: true,
  filters: [{ filterType: 'PRICE_FILTER', tickSize: '0.00010000' }],
};
const spot = { instId: 'TEST-USDT', instType: 'SPOT', state: 'live', tickSz: '0.0001', quoteCcy: 'USDT' };
const swap = { ...spot, instId: 'TEST-USDT-SWAP', instType: 'SWAP', settleCcy: 'USDT' };

it.each(routes)('optionally discovers live USDT %s %s listings on one route', async (venue, marketType, marketId, host) => {
  const fetchImpl = vi.fn(async (url: string) => {
    const endpoint = new URL(url);
    expect(endpoint.hostname).toBe(host);
    if (venue === 'okx') {
      expect(endpoint.searchParams.get('instType')).toBe(marketType === 'perp' ? 'SWAP' : 'SPOT');
      return Response.json({ code: '0', data: [spot, swap, { ...swap, instId: 'X-USDT-SWAP', state: 'suspend' },
        { ...spot, instId: 'BAD-USDC' }, { ...spot, instId: 'ABC/ETH-USDT' }, { ...spot, instId: 'X-USDT', state: 'suspend' }] });
    }
    const current = { ...symbol, contractType: 'PERPETUAL' };
    return Response.json({ symbols: [current, current, { ...current, status: 'BREAK', baseAsset: 'X', symbol: 'XUSDT' },
      { ...symbol, baseAsset: 'FAKE' }, { ...symbol, symbol: 'ABCUSDT', baseAsset: 'ABC', contractType: 'QUARTERLY', isSpotTradingAllowed: false }] });
  });
  let clock = 100;
  const core = createMarketCore({ fetchImpl, now: () => clock });
  expect(await core.searchSymbols()).toEqual(CURATED_SYMBOLS);
  await expect(core.searchSymbols({ ...request, listed: undefined })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  await expect(core.searchSymbols({ ...request, venue: undefined })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  expect(fetchImpl).not.toHaveBeenCalled();
  const input = { ...request, venue, marketType };
  const [first, second] = await Promise.all([core.searchSymbols(input), core.searchSymbols({ ...input, query: 'test/usdt' })]);
  expect(first).toMatchObject([{ marketId, pricePrecision: 4 }]);
  expect(second).toEqual(first);
  expect(await core.searchSymbols({ ...input, query: 'fakeusdt' })).toEqual([]);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  clock += 300_001;
  await core.searchSymbols(input);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  await core.close();
});

it('does not cache an invalid directory or generate candidates for missing listings', async () => {
  const fetchImpl = vi.fn().mockResolvedValueOnce(Response.json({ symbols: [] }))
    .mockResolvedValueOnce(Response.json({ symbols: [symbol] }));
  const core = createMarketCore({ fetchImpl });
  await expect(core.searchSymbols(request)).rejects.toMatchObject({ code: 'UPSTREAM_ERROR' });
  expect(await core.searchSymbols(request)).toHaveLength(1);
  expect(await core.searchSymbols()).toEqual(CURATED_SYMBOLS);
  await core.close();
  await expect(core.searchSymbols(request)).rejects.toThrow('closed');
});
