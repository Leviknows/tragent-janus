import { describe, expect, it, vi } from 'vitest';
import {
  GetBarsRequestSchema,
  IndicatorSeriesSchema,
  InspectAsOfResponseSchema,
  TIMEFRAME_MS,
  type Bar,
  type BarSnapshot,
  type CanonicalIndicatorRequest,
  type GetBarsRequest,
} from '@tragent-janus/protocol';
import {
  SnapshotCache,
  VenueRateLimiter,
  buildBarSnapshot,
  computeCanonicalIndicator,
  computeCanonicalIndicators,
  createExchangeFetcher,
  createMarketCore,
  detectGaps,
  normalizeBinanceSymbol,
  normalizeOkxSymbol,
  parseBinanceKlines,
  parseOkxCandles,
  truncateBarsForRequest,
} from '../index.js';

const minute = TIMEFRAME_MS['1m'];
const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;
const okx = { ...market, venue: 'okx' } as const;

function request(overrides: Partial<GetBarsRequest> = {}): GetBarsRequest {
  return GetBarsRequestSchema.parse({ market, timeframe: '1m', ...overrides });
}

function bar(i: number, close = 10, changes: Partial<Bar> = {}): Bar {
  return {
    openMs: i * minute,
    closeMs: (i + 1) * minute,
    open: close, high: close + 1, low: close - 1, close, volume: 1, closed: true,
    ...changes,
  };
}

function kline(i: number, close = 10) {
  return [i * minute, '10', '12', '9', String(close), '1.5', (i + 1) * minute - 1];
}

function candle(i: number, confirm = '1', close = 10) {
  return [String(i * minute), '10', '12', '9', String(close), '1.5', '15', '15', confirm];
}

function snapshotFor(closes: number[]) {
  return buildBarSnapshot(request(), closes.map((c, i) => bar(i, c)), 20_000 * minute);
}

const prices = snapshotFor([10, 12, 11, 15, 13, 16]);

describe('gap detection and window selection', () => {
  it('reports the first and last missing opens for single and multiple gaps', () => {
    expect(detectGaps([], '1m')).toEqual([]);
    expect(detectGaps([bar(0), bar(1)], '1m')).toEqual([]);
    expect(detectGaps([bar(0), bar(2), bar(3), bar(7)], '1m')).toEqual([
      { fromMs: 60_000, toMs: 60_000, missingBars: 1 },
      { fromMs: 240_000, toMs: 360_000, missingBars: 3 },
    ]);
    expect(detectGaps([bar(0), bar(15)], '5m')).toEqual([
      { fromMs: 300_000, toMs: 600_000, missingBars: 2 },
    ]);
  });

  const bars = [bar(0), bar(1), bar(2), bar(3, 99), bar(4, 7, { closed: false })];

  it('uses inclusive open times, applies limit last and respects the exchange close flag', () => {
    const select = (params: Partial<GetBarsRequest>) =>
      truncateBarsForRequest(bars, '1m', request(params), 6 * minute);
    expect(select({ fromMs: 1, toMs: 3 * minute })).toEqual(bars.slice(1, 4));
    expect(select({ includeUnclosed: false, limit: 2 })).toEqual(bars.slice(2, 4));
    expect(select({ limit: 1 })).toEqual([bars[4]]);
  });

  it('excludes future and intrabar prices even if upstream now marks them closed', () => {
    const replay = (asOfMs: number) =>
      truncateBarsForRequest(bars, '1m', request({ asOfMs }), 6 * minute);
    expect(replay(0)).toEqual([]);
    expect(replay(3 * minute)).toEqual(bars.slice(0, 3));
    expect(replay(4 * minute - 1)).toEqual(bars.slice(0, 3));
    expect(replay(5 * minute).at(-1)?.closed).toBe(true);
    expect(bars[4]?.closed).toBe(false);
  });
});

describe('immutable snapshots and LRU cache', () => {
  it('hashes canonical content including gaps, prices and flags, independent of generation time', () => {
    const tail = bar(2, 10, { closed: false });
    const build = (changes: Partial<Bar> = {}, at = 200_000) =>
      buildBarSnapshot(request(), [bar(0), { ...tail, ...changes }], at);
    const snapshot = build();
    const version = 'b0947883b6d6919625fb66470ef30b3da036bcdf08872074a3a2005f468e9ce0';
    expect(snapshot.meta).toEqual({
      market, timeframe: '1m', fromMs: 0, toMs: 120_000, asOfMs: null, barCount: 2,
      gaps: [{ fromMs: 60_000, toMs: 60_000, missingBars: 1 }],
      generatedAtMs: 200_000, snapshotVersion: version, hasUnclosedTail: true,
    });
    expect(build({}, 999_000).meta.snapshotVersion).toBe(version);
    expect(build({ close: 10.5 }).meta.snapshotVersion).not.toBe(version);
    expect(build({ closed: true }).meta.snapshotVersion).not.toBe(version);
    expect(() => { snapshot.meta.market.symbol = 'OTHER'; }).toThrow(TypeError);
    expect(() => { snapshot.meta.gaps[0]!.missingBars++; }).toThrow(TypeError);
    expect(() => { snapshot.bars[0]!.volume++; }).toThrow(TypeError);
    expect(() => snapshot.bars.pop()).toThrow(TypeError);
  });

  it('computes metadata after the replay cut and handles empty windows', () => {
    const bars = [bar(0), bar(4, 10, { closed: false })];
    const snap = buildBarSnapshot(request({ asOfMs: 299_999 }), bars, 500_000);
    expect(snap.bars).toEqual([bars[0]]);
    expect(snap.meta).toMatchObject({ gaps: [], barCount: 1, hasUnclosedTail: false, asOfMs: 299_999 });
    const empty = buildBarSnapshot(request({ asOfMs: 0 }), bars, 500_000);
    expect(empty.meta).toMatchObject({ fromMs: 0, toMs: 0, barCount: 0, hasUnclosedTail: false });
  });

  it('refreshes the LRU on lookup and evicts the least recently read version', () => {
    const cache = new SnapshotCache(2);
    const snap = (i: number) => buildBarSnapshot(request(), [bar(i)], 300_000);
    const first = snap(0);
    const second = snap(1);
    const third = snap(2);
    cache.set(first);
    cache.set(second);
    expect(cache.get(first.meta.snapshotVersion)).toBe(first);
    cache.set(third);
    expect(cache.get(second.meta.snapshotVersion)).toBeNull();
    expect(cache.get(first.meta.snapshotVersion)).toBe(first);
    expect(cache.get(third.meta.snapshotVersion)).toBe(third);
    cache.clear();
    expect(cache.get(third.meta.snapshotVersion)).toBeNull();
  });

  it('protects cached snapshot content even when set receives a mutable copy', () => {
    const cache = new SnapshotCache();
    const copy = structuredClone(prices);
    cache.set(copy);
    const cached = cache.get(prices.meta.snapshotVersion)!;
    copy.bars[0]!.volume = 42;
    expect(cached.bars[0]?.volume).toBe(1);
    expect(() => { cached.bars[0]!.volume = 2; }).toThrow(TypeError);
  });
});

describe('symbols and exchange candles', () => {
  it.each(['BTCUSDT', 'btc-usdt', 'BTC_USDT'])('normalizes %s for both venues', (symbol) => {
    expect(normalizeBinanceSymbol(symbol)).toBe('BTCUSDT');
    expect(normalizeOkxSymbol(symbol, 'spot')).toBe('BTC-USDT');
    expect(normalizeOkxSymbol(symbol, 'perp')).toBe('BTC-USDT-SWAP');
  });

  it('does not duplicate a SWAP suffix and can split other quote currencies', () => {
    expect(normalizeOkxSymbol('eth-usdt-swap', 'perp')).toBe('ETH-USDT-SWAP');
    expect(normalizeOkxSymbol('ETHUSDC', 'spot')).toBe('ETH-USDC');
    expect(normalizeOkxSymbol('ETH-BTC', 'spot')).toBe('ETH-BTC');
  });

  it('uses exclusive close times, keeps the latest duplicate and sorts Binance rows', () => {
    const rows = [kline(1), kline(0), kline(1, 11)];
    expect(parseBinanceKlines(rows, '1m', minute)).toEqual([
      bar(0, 10, { high: 12, volume: 1.5 }),
      bar(1, 11, { open: 10, low: 9, closed: false, volume: 1.5 }),
    ]);
    expect(parseBinanceKlines([kline(0)], '4h', minute)[0]).toMatchObject({
      closeMs: 14_400_000, closed: false,
    });
  });

  it('puts OKX newest-first candles in ascending order and requires both confirm and time', () => {
    const rows = [candle(2), candle(1, '0'), candle(0), candle(0, '1', 11)];
    const bars = parseOkxCandles(rows, '1m', 2 * minute);
    expect(bars.map((b) => [b.openMs, b.close, b.closed])).toEqual([
      [0, 11, true], [60_000, 10, false], [120_000, 10, false],
    ]);
    expect(bars[0]?.volume).toBe(1.5);
    expect(rows[0]?.[0]).toBe('120000');
  });

  it.each([
    () => parseBinanceKlines({}, '1m', minute),
    () => parseBinanceKlines([kline(0, 50)], '1m', minute),
    () => parseBinanceKlines([[0, null, 2, 0, 1, 1]], '1m', minute),
    () => parseOkxCandles([candle(0, 'yes')], '1m', minute),
    () => parseOkxCandles([[0, 1, 1, 1, 1, '', 0, 0, '1']], '1m', minute),
    () => parseOkxCandles([[0, 1, 1, 1, 1, -1, 0, 0, '1']], '1m', minute),
  ])('rejects malformed exchange data (%#)', (parse) => {
    expect(parse).toThrow(expect.objectContaining({ code: 'UPSTREAM_ERROR', statusCode: 502 }));
  });
});

describe('per-venue rate limiting', () => {
  it('accounts for partial refills, burst capacity and independent venues', () => {
    let clock = 0;
    const limiter = new VenueRateLimiter({ binance: { capacity: 2, refillRate: 2 } }, () => clock);
    limiter.acquire('binance');
    limiter.acquire('binance');
    clock = 250;
    expect(() => limiter.acquire('binance')).toThrow(expect.objectContaining({
      code: 'RATE_LIMITED', statusCode: 429, details: { retryAfterMs: 250 },
    }));
    limiter.acquire('okx');
    clock = 500;
    limiter.acquire('binance');
    clock = 10_000;
    limiter.acquire('binance');
    limiter.acquire('binance');
    expect(() => limiter.acquire('binance')).toThrow(expect.objectContaining({
      details: { retryAfterMs: 500 },
    }));
  });

  it('extends cooldowns without letting a shorter response overwrite one already in effect', () => {
    let clock = 1_000;
    const limiter = new VenueRateLimiter({}, () => clock);
    expect(() => limiter.onRateLimit('okx', '3')).toThrow(expect.objectContaining({
      code: 'RATE_LIMITED', statusCode: 429, details: { retryAfterMs: 3000 },
    }));
    clock = 2_000;
    expect(() => limiter.onRateLimit('okx', '1')).toThrow();
    expect(() => limiter.acquire('okx')).toThrow(expect.objectContaining({
      details: { retryAfterMs: 2000 },
    }));
    limiter.acquire('binance');
    clock = 4_000;
    limiter.acquire('okx');
  });

  it.each([
    { status: 429, retry: '4', expected: 4000, venue: 'binance' },
    { status: 418, retry: 'Thu, 01 Jan 1970 00:00:07 GMT', expected: 6000, venue: 'binance' },
    { status: 200, retry: '2', expected: 2000, venue: 'okx' },
    { status: 403, retry: '2', expected: 2000, venue: 'okx' },
    { status: 429, retry: '', expected: 1000, venue: 'okx' },
  ] as const)('honors $venue $status with Retry-After "$retry"', async ({ status, retry, expected, venue }) => {
    let clock = 1000;
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(venue === 'okx' ? '{"code":"50011"}' : 'blocked', {
        status, headers: retry ? { 'Retry-After': retry } : {},
      }))
      .mockResolvedValueOnce(Response.json(venue === 'okx' ? { code: '0', data: [] } : []));
    const load = createExchangeFetcher({ fetchImpl, now: () => clock });
    const req = request({ market: { ...market, venue } });
    await expect(load(req)).rejects.toMatchObject({
      code: 'RATE_LIMITED', statusCode: 429, details: { retryAfterMs: expected },
    });
    clock += expected - 1;
    await expect(load(req)).rejects.toMatchObject({
      code: 'RATE_LIMITED', statusCode: 429, details: { retryAfterMs: 1 },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock++;
    await expect(load(req)).resolves.toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('public REST requests', () => {
  it.each([
    ['spot', 'https://api.binance.com/api/v3/klines'],
    ['perp', 'https://fapi.binance.com/fapi/v1/klines'],
  ] as const)('requests Binance %s klines with inclusive bounds', async (marketType, endpoint) => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => Response.json([kline(1)]));
    const fetchBars = createExchangeFetcher({ fetchImpl, now: () => 5 * minute });
    const bars = await fetchBars(request({
      market: { ...market, marketType, symbol: 'btc-usdt' },
      fromMs: minute, toMs: 3 * minute, asOfMs: 2 * minute, limit: 5,
    }));
    const [url, init] = fetchImpl.mock.calls[0]!;
    const { origin, pathname, searchParams } = new URL(url);
    expect(origin + pathname).toBe(endpoint);
    expect(Object.fromEntries(searchParams)).toEqual({
      symbol: 'BTCUSDT', interval: '1m', startTime: '60000', endTime: '120000', limit: '5',
    });
    expect(init?.method ?? 'GET').toBe('GET');
    expect(bars[0]).toMatchObject({ openMs: minute, closeMs: 2 * minute, closed: true });
  });

  it.each([
    ['1m', '1m'], ['5m', '5m'], ['15m', '15m'], ['1h', '1H'], ['4h', '4H'], ['1d', '1Dutc'],
  ] as const)('requests OKX spot %s with the venue interval %s', async (timeframe, interval) => {
    const fetchImpl = vi.fn(async (_url: string) => Response.json({ code: '0', data: [candle(0)] }));
    const fetchBars = createExchangeFetcher({ fetchImpl, now: () => TIMEFRAME_MS[timeframe] });
    const bars = await fetchBars(request({ market: okx, timeframe }));
    const url = new URL(fetchImpl.mock.calls[0]![0]);
    expect(url.origin + url.pathname).toBe('https://www.okx.com/api/v5/market/candles');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      instId: 'BTC-USDT', bar: interval, limit: '200',
    });
    expect(bars[0]).toMatchObject({ closeMs: TIMEFRAME_MS[timeframe], closed: true });
  });

  it('requests older OKX swap candles with an exclusive after cursor', async () => {
    const fetchImpl = vi.fn(async (_url: string) =>
      Response.json({ code: '0', data: [candle(1), candle(0)] }));
    const fetchBars = createExchangeFetcher({ fetchImpl, now: () => 10_000 * minute });
    const bars = await fetchBars(request({
      market: { ...okx, marketType: 'perp' }, asOfMs: 90_000, toMs: minute,
    }));
    const url = new URL(fetchImpl.mock.calls[0]![0]);
    expect(url.pathname).toBe('/api/v5/market/history-candles');
    expect(url.searchParams.get('instId')).toBe('BTC-USDT-SWAP');
    expect(url.searchParams.get('after')).toBe('60001');
    expect(bars.map((b) => b.closed)).toEqual([true, false]);
  });

  it.each([
    { venue: 'binance', response: () => Response.json([], { status: 503 }) },
    { venue: 'binance', response: () => new Response('not json') },
    { venue: 'binance', response: () => { throw new TypeError('network offline'); } },
    { venue: 'okx', response: () => Response.json({ code: '51000', data: [] }) },
    { venue: 'okx', response: () => Response.json({ code: '0', data: [candle(1, 'bad')] }) },
    { venue: 'okx', response: () => Response.json({ code: '0', data: [] }, { status: 400 }) },
  ] as const)('maps $venue network, HTTP, body and schema errors to 502 (%#)', async ({ venue, response }) => {
    const load = createExchangeFetcher({ fetchImpl: async () => response() });
    await expect(load(request({ market: { ...market, venue } }))).rejects.toMatchObject({
      name: 'JanusServiceError', code: 'UPSTREAM_ERROR', statusCode: 502,
    });
  });
});

describe('backwards pagination', () => {
  it.each([
    { venue: 'okx', pageSize: 300, cursor: 'after', next: '120000' },
    { venue: 'binance', pageSize: 1000, cursor: 'endTime', next: '119999' },
  ] as const)('joins $venue pages without repeating the boundary', async ({ venue, pageSize, cursor, next }) => {
    const fetchImpl = vi.fn(async (input: string) => {
      const params = new URL(input).searchParams;
      const end = params.has(cursor) ? 2 : pageSize + 2;
      const start = end - Number(params.get('limit'));
      const indices = Array.from({ length: end - start }, (_, i) => start + i);
      return Response.json(venue === 'okx'
        ? { code: '0', data: indices.reverse().map((i) => candle(i)) }
        : indices.map((i) => kline(i)));
    });
    const fetchBars = createExchangeFetcher({ fetchImpl, now: () => 3000 * minute });
    const bars = await fetchBars(request({ market: { ...market, venue }, limit: pageSize + 2 }));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const first = new URL(fetchImpl.mock.calls[0]![0]);
    const second = new URL(fetchImpl.mock.calls[1]![0]);
    expect(first.searchParams.get('limit')).toBe(String(pageSize));
    expect(second.searchParams.get(cursor)).toBe(next);
    expect(second.searchParams.get('limit')).toBe('2');
    expect(bars.map((b) => b.openMs)).toEqual(Array.from({ length: pageSize + 2 }, (_, i) => i * minute));
  });

  it('caps OKX history-candles pages at 100 bars so pagination does not terminate early', async () => {
    const requestedLimits: number[] = [];
    const totalBars = 250;
    const fetchImpl = vi.fn(async (input: string) => {
      const url = new URL(input);
      expect(url.pathname).toBe('/api/v5/market/history-candles');
      const limit = Number(url.searchParams.get('limit'));
      requestedLimits.push(limit);
      expect(limit).toBeLessThanOrEqual(100);
      const afterMs = Number(url.searchParams.get('after'));
      const endIndex = Math.floor((afterMs - 1) / minute);
      const startIndex = Math.max(0, endIndex - limit + 1);
      const rows = Array.from(
        { length: endIndex - startIndex + 1 },
        (_, i) => candle(startIndex + i),
      ).reverse();
      return Response.json({ code: '0', data: rows });
    });
    const fetchBars = createExchangeFetcher({ fetchImpl, now: () => 10_000 * minute });
    const req = request({
      market: { ...okx, marketType: 'perp' },
      asOfMs: totalBars * minute,
      limit: totalBars,
    });
    const bars = await fetchBars(req);
    const snap = buildBarSnapshot(req, bars, 10_000 * minute);
    // Forming tail bar at index 250 increments target by 1 so all 250 closed slots are filled.
    expect(requestedLimits).toEqual([100, 100, 51]);
    expect(snap.bars).toHaveLength(totalBars);
    expect(snap.meta.hasUnclosedTail).toBe(false);
    expect(snap.bars[0]?.openMs).toBe(0);
    expect(snap.bars.at(-1)?.openMs).toBe((totalBars - 1) * minute);
  });

  it('fills a closed-only limit even when the replay candle is still forming', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      const params = new URL(url).searchParams;
      const newest = Math.floor(Number(params.get('endTime')) / minute);
      const count = Number(params.get('limit'));
      // Binance returns the earliest opens if startTime is supplied.
      const oldest = params.has('startTime') ? Number(params.get('startTime')) / minute : newest - count + 1;
      return Response.json(Array.from({ length: count }, (_, i) => kline(oldest + i)));
    });
    const fetchBars = createExchangeFetcher({ fetchImpl, now: () => 100 * minute });
    const req = request({ fromMs: 0, asOfMs: 10.5 * minute, limit: 2, includeUnclosed: false });
    const bars = await fetchBars(req);
    expect(buildBarSnapshot(req, bars, 100 * minute).bars.map((b) => b.openMs)).toEqual([
      8 * minute, 9 * minute,
    ]);
  });
});

const allIndicators: CanonicalIndicatorRequest[] = [
  { kind: 'sma' }, { kind: 'ema' }, { kind: 'vegas' }, { kind: 'rsi' },
  { kind: 'macd' }, { kind: 'boll' }, { kind: 'atr' }, { kind: 'vwap' },
];

const invalidIndicators: CanonicalIndicatorRequest[] = [
  { kind: 'sma', params: { period: 0 } },
  { kind: 'ema', params: { period: 1.5 } },
  { kind: 'vegas', params: { mid: 12 } },
  { kind: 'vegas', params: { mid: 170 } },
  { kind: 'macd', params: { fast: 26 } },
  { kind: 'macd', params: { signal: -1 } },
  { kind: 'rsi', params: { period: '14' } },
  { kind: 'atr', params: { period: Infinity } },
  { kind: 'boll', params: { stdDev: 0 } },
  { kind: 'vwap', params: { period: 1 } },
];

describe('canonical indicators', () => {
  it('aligns an SMA with the exact snapshot and keeps nulls during warm-up', () => {
    const series = computeCanonicalIndicator(prices, { id: 'ma', kind: 'sma', params: { period: 3 } });
    expect(series.spec).toEqual({
      id: 'ma', kind: 'sma', source: 'canonical', params: { period: 3 }, pane: 'overlay',
    });
    expect(series.snapshotVersion).toBe(prices.meta.snapshotVersion);
    expect(series.points.map((point) => point.openMs)).toEqual([0, 60000, 120000, 180000, 240000, 300000]);
    expect(series.points.map((point) => point.values)).toEqual([
      { sma: null }, { sma: null }, { sma: 11 }, { sma: 38 / 3 }, { sma: 13 }, { sma: 44 / 3 },
    ]);
    expect(computeCanonicalIndicator(prices, { kind: 'sma' }).spec.params).toEqual({ period: 20 });
  });

  it('seeds EMA and all three Vegas lines with their own initial SMA', () => {
    const ema = computeCanonicalIndicator(prices, { kind: 'ema', params: { period: 3 } });
    expect(ema.points.map(({ values }) => values.ema)).toEqual([null, null, 11, 13, 13, 14.5]);
    const vegas = computeCanonicalIndicator(prices, {
      kind: 'vegas', params: { fast: 2, mid: 3, slow: 4 },
    });
    expect(vegas.points.map(({ values }) => values.mid)).toEqual([null, null, 11, 13, 13, 14.5]);
    expect(vegas.points[1]?.values).toEqual({ fast: 11, mid: null, slow: null });
    expect(vegas.points[3]?.values).toEqual({ fast: expect.closeTo(41 / 3, 10), mid: 13, slow: 12 });
    expect(vegas.points[5]?.values).toEqual({
      fast: expect.closeTo(407 / 27, 10), mid: 14.5, slow: expect.closeTo(13.84, 10),
    });
  });

  it('smooths only changes with Wilder RMA and handles RSI extremes', () => {
    const rsi = (snapshot: BarSnapshot) =>
      computeCanonicalIndicator(snapshot, { kind: 'rsi', params: { period: 3 } })
        .points.map(({ values }) => values.rsi);
    expect(rsi(prices)).toEqual([
      null, null, null, expect.closeTo(600 / 7, 10), expect.closeTo(60, 10), expect.closeTo(5100 / 67, 10),
    ]);
    expect(rsi(snapshotFor([4, 4, 4, 4]))[3]).toBe(50);
    expect(rsi(snapshotFor([1, 2, 3, 4]))[3]).toBe(100);
    expect(rsi(snapshotFor([4, 3, 2, 1]))[3]).toBe(0);
  });

  it('seeds the MACD signal from actual MACD values, excluding warm-up nulls', () => {
    const series = computeCanonicalIndicator(prices, {
      kind: 'macd', params: { fast: 2, slow: 3, signal: 2 },
    });
    const near = (n: number) => expect.closeTo(n, 10);
    expect(series.points.map(({ values }) => values)).toEqual([
      { macd: null, signal: null, histogram: null },
      { macd: null, signal: null, histogram: null },
      { macd: 0, signal: null, histogram: null },
      { macd: near(2 / 3), signal: near(1 / 3), histogram: near(1 / 3) },
      { macd: near(2 / 9), signal: near(7 / 27), histogram: near(-1 / 27) },
      { macd: near(31 / 54), signal: near(38 / 81), histogram: near(17 / 162) },
    ]);
  });

  it('uses population variance for Bollinger bands, even at large price offsets', () => {
    const boll = (snapshot: BarSnapshot) => computeCanonicalIndicator(snapshot, {
      kind: 'boll', params: { period: 3, stdDev: 2 },
    }).points;
    const points = boll(prices);
    expect(points[1]?.values).toEqual({ upper: null, middle: null, lower: null });
    expect(points[2]?.values).toEqual({ upper: 11 + 2 * Math.sqrt(2 / 3), middle: 11, lower: 11 - 2 * Math.sqrt(2 / 3) });
    expect(points[3]?.values).toEqual({
      upper: expect.closeTo((38 + 2 * Math.sqrt(26)) / 3, 10),
      middle: 38 / 3,
      lower: expect.closeTo((38 - 2 * Math.sqrt(26)) / 3, 10),
    });
    const offset = 1_000_000_000;
    expect(boll(snapshotFor([offset - 1, offset, offset + 1]))[2]?.values.upper)
      .toBe(offset + 2 * Math.sqrt(2 / 3));
  });

  it('includes high-low on bar zero and gaps from the prior close in Wilder ATR', () => {
    const atr = (period: number) => computeCanonicalIndicator(prices, { kind: 'atr', params: { period } })
      .points.map(({ values }) => values.atr);
    expect(atr(1)).toEqual([2, 3, 2, 5, 3, 4]);
    expect(atr(3)).toEqual([
      null, null, 7 / 3, expect.closeTo(29 / 9, 10), expect.closeTo(85 / 27, 10), expect.closeTo(278 / 81, 10),
    ]);
  });

  it('weights typical prices by volume, resets at UTC midnight and tolerates zero volume', () => {
    const snapshot = buildBarSnapshot(request(), [
      bar(1437, 7, { volume: 0 }),
      bar(1438, 9, { high: 13, low: 8, volume: 2 }), // typical price 10
      bar(1439, 16, { volume: 1 }),
      bar(1440, 17, { volume: 0 }),
      bar(1441, 18, { high: 20, low: 13, volume: 5 }), // typical price 17
      bar(1442, 20, { volume: 0 }),
    ], 2 * TIMEFRAME_MS['1d']);
    const series = computeCanonicalIndicator(snapshot, { kind: 'vwap' });
    expect(series.points.map((point) => point.values.vwap)).toEqual([null, 10, 12, null, 17, 17]);
  });

  it('keeps defaults, canonical source, panes, timestamps and versions in batch order', () => {
    const series = computeCanonicalIndicators(prices, allIndicators);
    expect(series.map(({ spec }) => [spec.kind, spec.pane, spec.params])).toEqual([
      ['sma', 'overlay', { period: 20 }],
      ['ema', 'overlay', { period: 20 }],
      ['vegas', 'overlay', { fast: 12, mid: 144, slow: 169 }],
      ['rsi', 'panel', { period: 14 }],
      ['macd', 'panel', { fast: 12, slow: 26, signal: 9 }],
      ['boll', 'overlay', { period: 20, stdDev: 2 }],
      ['atr', 'panel', { period: 14 }],
      ['vwap', 'overlay', {}],
    ]);
    for (const entry of series) {
      expect(entry.spec.source).toBe('canonical');
      expect(entry.snapshotVersion).toBe(prices.meta.snapshotVersion);
      expect(entry.points.map((p) => p.openMs)).toEqual(prices.bars.map((b) => b.openMs));
      IndicatorSeriesSchema.parse(entry);
    }
  });

  it('matches every prefix through the full default Vegas warm-up and UTC session change', () => {
    const bars = Array.from({ length: 180 }, (_, i) =>
      bar(1350 + i, 50 + (i * 17) % 23, { volume: i % 5 }));
    const make = (rows: Bar[]) => buildBarSnapshot(request(), rows, 2000 * minute);
    const full = computeCanonicalIndicators(make(bars), allIndicators);
    for (let i = 0; i < bars.length; i++) {
      const prefix = computeCanonicalIndicators(make(bars.slice(0, i + 1)), allIndicators);
      expect(prefix.map((s) => s.points.at(-1))).toEqual(full.map((s) => s.points[i]));
    }
  });

  it.each(invalidIndicators)('rejects invalid $kind parameters (%#)', (req) => {
    expect(() => computeCanonicalIndicator(prices, req)).toThrow(expect.objectContaining({
      code: 'INVALID_PARAMS', statusCode: 400,
    }));
  });
});

describe('market core service', () => {
  it('coalesces simultaneous lookups, caches the result and releases the flight after success', async () => {
    const fetchImpl = vi.fn(async () => Response.json([kline(0), kline(1)]));
    const core = createMarketCore({ fetchImpl, now: () => minute });
    const [a, b, c] = await Promise.all([
      core.getBars(request()), core.getBars(request()), core.getBars(request()),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
    expect(b).toBe(c);
    expect(a.meta).toMatchObject({ hasUnclosedTail: true, barCount: 2, generatedAtMs: minute });
    expect(await core.getSnapshot(a.meta.snapshotVersion)).toBe(a);
    await core.getBars(request());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await core.close();
    expect(await core.getSnapshot(a.meta.snapshotVersion)).toBeNull();
  });

  it('shares the same REST page across symbol aliases and different local filters', async () => {
    const fetchImpl = vi.fn(async () => Response.json([kline(0), kline(1)]));
    const core = createMarketCore({
      fetchImpl, now: () => minute, rateLimits: { binance: { capacity: 1 } },
    });
    const [live, closed] = await Promise.all([
      core.getBars(request()),
      core.getBars(request({ market: { ...market, symbol: 'btc-usdt' }, includeUnclosed: false })),
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(live.bars).toHaveLength(2);
    expect(closed.bars).toHaveLength(1);
    expect(closed.meta.hasUnclosedTail).toBe(false);
    expect(closed.meta.snapshotVersion).not.toBe(live.meta.snapshotVersion);
  });

  it('releases a rejected flight and limits only the venue that used its budget', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json([kline(0)]))
      .mockResolvedValueOnce(Response.json({ code: '0', data: [candle(1)] }));
    const core = createMarketCore({
      fetchImpl, now: () => minute, rateLimits: { binance: { capacity: 2, refillRate: 1 } },
    });
    const attempts = await Promise.allSettled([core.getBars(request()), core.getBars(request())]);
    for (const attempt of attempts) {
      expect(attempt).toMatchObject({ status: 'rejected', reason: { code: 'UPSTREAM_ERROR', statusCode: 502 } });
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await expect(core.getBars(request())).resolves.toMatchObject({ meta: { barCount: 1 } });
    await expect(core.getBars(request())).rejects.toMatchObject({ code: 'RATE_LIMITED', statusCode: 429 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const other = await core.getBars(request({ market: okx }));
    expect(other.bars[0]?.openMs).toBe(minute);
  });

  it('returns the original indicator values by version without a fetch and reports evicted versions', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([kline(0), kline(1, 12)]))
      .mockResolvedValueOnce(Response.json([kline(0), kline(1, 10)]));
    const core = createMarketCore({ fetchImpl, now: () => 3 * minute, maxSnapshots: 1 });
    const { meta } = await core.getBars(request());
    const indicators: CanonicalIndicatorRequest[] = [{ kind: 'sma', params: { period: 2 } }];
    const reference = { snapshotVersion: meta.snapshotVersion, indicators };
    const first = await core.getIndicators(reference);
    expect(first.meta).toBe(meta);
    expect(first.series[0]?.snapshotVersion).toBe(meta.snapshotVersion);
    expect(first.series[0]?.points.at(-1)?.values).toEqual({ sma: 11 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const latest = await core.getIndicators({ ...request(), indicators });
    expect(latest.meta.snapshotVersion).not.toBe(meta.snapshotVersion);
    expect(latest.series[0]?.snapshotVersion).toBe(latest.meta.snapshotVersion);
    expect(latest.series[0]?.points.at(-1)?.values).toEqual({ sma: 10 });
    expect(await core.getSnapshot(meta.snapshotVersion)).toBeNull();
    await expect(core.getIndicators(reference)).rejects.toMatchObject({
      code: 'SNAPSHOT_NOT_FOUND', statusCode: 404,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('inspects only completed, confirmed candles and binds every series to the replay version', async () => {
    const fetchImpl = vi.fn(async () => Response.json({
      code: '0', data: [candle(4, '1', 12), candle(3, '1', 12), candle(2, '0'), candle(1, '1', 11), candle(0)],
    }));
    const core = createMarketCore({ fetchImpl, now: () => 100 * minute });
    const response = await core.inspectAsOf({
      market: okx, timeframe: '1m', asOfMs: 3 * minute + 1, limit: 10,
      indicators: [{ kind: 'ema', params: { period: 2 } }, { kind: 'vwap' }],
    });
    InspectAsOfResponseSchema.parse(response);
    const { snapshot, indicators } = response;
    expect(snapshot.meta).toMatchObject({ asOfMs: 180_001, hasUnclosedTail: false, barCount: 2 });
    expect(snapshot.bars.map((b) => [b.openMs, b.closed])).toEqual([[0, true], [60_000, true]]);
    expect(indicators).toHaveLength(2);
    for (const series of indicators) {
      expect(series.snapshotVersion).toBe(snapshot.meta.snapshotVersion);
      expect(series.points.map((p) => p.openMs)).toEqual([0, 60_000]);
    }
    expect(indicators[0]?.points.at(-1)?.values).toEqual({ ema: 10.5 });
    expect(await core.getSnapshot(snapshot.meta.snapshotVersion)).toBe(snapshot);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid requests, ranges and indicator parameters before accessing the network', async () => {
    const fetchImpl = vi.fn(async () => Response.json([]));
    const core = createMarketCore({ fetchImpl });
    const invalid = { code: 'INVALID_PARAMS', statusCode: 400 };
    await expect(core.getSnapshot('bad-version')).rejects.toMatchObject(invalid);
    await expect(core.getBars({ ...request(), limit: 1501 })).rejects.toMatchObject(invalid);
    await expect(core.getBars(request({ fromMs: 2, toMs: 1 }))).rejects.toMatchObject(invalid);
    await expect(core.getIndicators({ ...request(), indicators: [] })).rejects.toMatchObject(invalid);
    await expect(core.getIndicators({
      ...request(), snapshotVersion: 'bad-version', indicators: [{ kind: 'ema' }],
    })).rejects.toMatchObject(invalid);
    await expect(core.getIndicators({ ...request(), indicators: invalidIndicators })).rejects.toMatchObject(invalid);
    await expect(core.inspectAsOf({ ...request(), asOfMs: -1, indicators: [] })).rejects.toMatchObject(invalid);
    await expect(core.inspectAsOf({ ...request(), asOfMs: 0, indicators: invalidIndicators }))
      .rejects.toMatchObject(invalid);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
