import { parseMarketId, type SymbolCatalogEntry } from '@tragent-janus/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPairSearch, pairQuery } from '../symbolDialog';

const live = { offline: false, replayActive: false };
function entry(marketId: string): SymbolCatalogEntry {
  const market = parseMarketId(marketId);
  return { market, marketId, exchange: market.venue, description: market.symbol, type: 'crypto' };
}

describe('symbol dialog candidate lookup', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('only forwards complete pairs and supported prefixes', () => {
    expect(pairQuery(' NEAR-USDT ')).toBe('NEARUSDT');
    expect(pairQuery('binance_perp:near/usdt')).toBe('BINANCE_PERP:NEARUSDT');
    expect(pairQuery('OKX_PERP:NEAR-USDT-SWAP')).toBe('OKX_PERP:NEARUSDT-SWAP');
    for (const query of ['NEAR', 'BTC', 'NEAR-US', 'CME:NEARUSDT', 'BINANCE:NEAR-USDT-SWAP', 'a/b/c/USDT']) {
      expect(pairQuery(query)).toBe('');
    }
  });

  it('debounces, normalizes symbols and drops unrelated venues, pairs and inconsistent IDs', async () => {
    const wanted = entry('OKX_PERP:NEAR-USDT-SWAP');
    const search = vi.fn().mockResolvedValue([
      wanted, entry('OKX:NEAR-USDT'), entry('OKX_PERP:XNEAR-USDT-SWAP'),
      { ...wanted, marketId: 'OKX_PERP:MISMATCH' },
    ]);
    const update = vi.fn();
    const lookup = createPairSearch(search, update);
    lookup.schedule('NEARUSDT', live);
    await vi.advanceTimersByTimeAsync(80);
    lookup.schedule('OKX_PERP:NEAR-USDT', live);
    await vi.advanceTimersByTimeAsync(230);
    expect(search).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20);
    expect(search).toHaveBeenCalledExactlyOnceWith('OKX_PERP:NEARUSDT');
    expect(update).toHaveBeenCalledExactlyOnceWith([wanted]);
  });

  it('cancels late replies on replay, disconnect, new input or closing', async () => {
    let resolve!: (entries: SymbolCatalogEntry[]) => void;
    const search = vi.fn(() => new Promise<SymbolCatalogEntry[]>(done => { resolve = done; }));
    const update = vi.fn();
    const lookup = createPairSearch(search, update);
    const stop = [
      () => lookup.schedule('NEARUSDT', { ...live, offline: true }),
      () => lookup.schedule('NEARUSDT', { ...live, replayActive: true }),
      () => lookup.schedule('NEARUSDT', { ...live, disconnected: true }),
      () => lookup.schedule('NEAR', live),
      () => lookup.cancel(),
    ];
    for (const fn of stop) {
      lookup.schedule('NEARUSDT', live);
      await vi.advanceTimersByTimeAsync(250);
      fn();
      resolve([entry('BINANCE:NEARUSDT')]);
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(search).toHaveBeenCalledTimes(stop.length);
    expect(update).not.toHaveBeenCalled();
  });

  it('distinguishes a search error from an empty response and allows a retry', async () => {
    const search = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
    const update = vi.fn();
    const lookup = createPairSearch(search, update);
    lookup.schedule('NEARUSDT', live);
    await vi.advanceTimersByTimeAsync(250);
    expect(update).toHaveBeenLastCalledWith(null);
    lookup.schedule('NEARUSDT', live);
    await vi.advanceTimersByTimeAsync(250);
    expect(update).toHaveBeenLastCalledWith([]);
  });
});
