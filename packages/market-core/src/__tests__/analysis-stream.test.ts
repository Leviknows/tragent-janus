import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AnalysisOptionsSchema,
  GetMarketAnalysisResponseSchema,
  LiveStreamEventSchema,
  MarketQuoteSchema,
  SymbolCatalogEntrySchema,
  TIMEFRAME_MS,
  formatMarketId,
  type Bar,
  type LiveStreamEvent,
  type MarketQuote,
  type MarketRef,
  type Timeframe,
} from '@tragent-janus/protocol';
import {
  CURATED_SYMBOLS,
  buildBarSnapshot,
  computeCanonicalIndicator,
  computeMarketAnalysis,
  createMarketCore,
  searchSymbols,
  type MinimalWebSocket,
} from '../index.js';

const start = Date.UTC(2025, 0, 1);
const hour = TIMEFRAME_MS['1h'];
const minute = TIMEFRAME_MS['1m'];
const binance = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;
const okx = { venue: 'okx', marketType: 'spot', symbol: 'ETH-USDT' } as const;
const query = { market: binance, timeframe: '1h', limit: 200, includeUnclosed: true } as const;
const options = AnalysisOptionsSchema.parse({
  patternLookbackBars: 10, divergenceRsiPeriod: 7, divergenceLeft: 2, divergenceRight: 2,
  includeHiddenDivergences: true, svpRows: 12, maxItemsPerDetector: 200,
});

// Seven UTC sessions with repeated turns, gaps, breaks, and both kinds of RSI divergence.
const history: Bar[] = Array.from({ length: 168 }, (_, i) => {
  const close = 100 + Math.round(20 * Math.sin(i * 0.47) + 11 * Math.sin(i * 0.17));
  const openMs = start + i * hour;
  return {
    openMs, closeMs: openMs + hour, open: close, high: close + 1, low: close - 1,
    close, volume: 1, closed: true,
  };
});
const nowMs = start + 200 * hour;
const snapshot = buildBarSnapshot(query, history, nowMs);

describe('headless market analysis', () => {
  it('returns actual hits from all five detectors with exact bar times and canonical RSI', () => {
    const result = computeMarketAnalysis(snapshot, options);
    expect(GetMarketAnalysisResponseSchema.parse(result)).toEqual(result);
    expect(result.meta).toEqual(snapshot.meta);
    const time = (index: number | null) => index === null ? null : history[index]!.openMs;
    expect(result.candlePatterns!.length).toBeGreaterThan(0);
    for (const hit of result.candlePatterns!) {
      expect(hit.openMs).toBe(time(hit.index));
      expect(hit.index).toBeGreaterThanOrEqual(history.length - options.patternLookbackBars);
    }
    expect(result.fairValueGaps!.length).toBeGreaterThan(0);
    for (const gap of result.fairValueGaps!) {
      expect(gap).toMatchObject({
        openMs: time(gap.index), formedOpenMs: time(gap.formedIndex),
        filledAtOpenMs: time(gap.filledAtIndex), open: gap.filledAtIndex === null,
      });
    }
    expect(result.orderBlocks!.length).toBeGreaterThan(0);
    for (const block of result.orderBlocks!) {
      expect(block).toMatchObject({
        openMs: time(block.index), formedOpenMs: time(block.formedIndex), swingOpenMs: time(block.swingIndex),
        brokenAtOpenMs: time(block.brokenAtIndex), active: block.brokenAtIndex === null,
      });
    }
    const rsi = computeCanonicalIndicator(snapshot, {
      kind: 'rsi', params: { period: options.divergenceRsiPeriod },
    }).points;
    expect(result.divergences!.map((d) => d.hidden)).toEqual([true, false]);
    for (const d of result.divergences!) {
      expect(d).toMatchObject({
        fromOpenMs: time(d.fromIndex), toOpenMs: time(d.toIndex),
        confirmedIndex: d.toIndex + options.divergenceRight, confirmedOpenMs: time(d.confirmedIndex),
        valueFrom: rsi[d.fromIndex]!.values.rsi, valueTo: rsi[d.toIndex]!.values.rsi,
      });
    }
    expect(result.sessionVolumeProfiles).toHaveLength(7);
    for (const p of result.sessionVolumeProfiles!) {
      expect(p).toMatchObject({
        startOpenMs: time(p.startIndex), endOpenMs: time(p.endIndex), sessionTimeMs: time(p.startIndex),
        totalVolume: 24, rowCount: 12,
      });
      expect(p).not.toHaveProperty('volumes');
    }
    const limited = computeMarketAnalysis(snapshot, { ...options, maxItemsPerDetector: 1 });
    for (const key of [
      'candlePatterns', 'fairValueGaps', 'orderBlocks', 'divergences', 'sessionVolumeProfiles',
    ] as const) {
      expect(limited[key]).toEqual(result[key]!.slice(-1));
    }
  });

  it('returns empty arrays for requested detectors only, including on an empty snapshot', () => {
    const empty = buildBarSnapshot(query, [], nowMs);
    expect(computeMarketAnalysis(empty, options)).toEqual({
      meta: empty.meta, candlePatterns: [], fairValueGaps: [], orderBlocks: [],
      divergences: [], sessionVolumeProfiles: [],
    });
    const single = computeMarketAnalysis(snapshot, {
      ...options, detectors: ['fair_value_gaps', 'fair_value_gaps'], fvgMinPercent: 100,
    });
    expect(single).toEqual({ meta: snapshot.meta, fairValueGaps: [] });
  });

  it('cuts off future and unconfirmed OKX candles before any detector can see them', async () => {
    const data = history.map((b, i) =>
      [b.openMs, b.open, b.high, b.low, b.close, b.volume, 0, 0, i === 95 ? '0' : '1']);
    const fetchImpl = vi.fn(async () => Response.json({ code: '0', data: data.toReversed() }));
    const core = createMarketCore({ fetchImpl, now: () => nowMs });
    const req = { ...query, market: okx, asOfMs: start + 96.5 * hour };
    const result = await core.getMarketAnalysis({ ...req, ...options });
    expect(result.meta).toMatchObject({ asOfMs: req.asOfMs, hasUnclosedTail: false, barCount: 95 });
    const prefix = buildBarSnapshot(req, history.slice(0, 95), nowMs);
    expect(result).toEqual(computeMarketAnalysis(prefix, options));
    expect(await core.getSnapshot(result.meta.snapshotVersion)).toEqual(prefix);
    for (const items of Object.values(result)) {
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        for (const [key, value] of Object.entries(item)) {
          if (/openMs$/i.test(key) && typeof value === 'number') {
            expect(value + hour).toBeLessThanOrEqual(req.asOfMs);
          }
        }
      }
    }
    await core.close();
  });

  it('resolves a version locally and never falls back to a query for missing or malformed versions', async () => {
    const fetchImpl = vi.fn(async () => Response.json([[start, 10, 12, 9, 11, 2]]));
    const core = createMarketCore({ fetchImpl, now: () => nowMs });
    const saved = await core.getBars(query);
    const req = { ...options, ...query, snapshotVersion: saved.meta.snapshotVersion };
    expect(await core.getMarketAnalysis(req)).toEqual(computeMarketAnalysis(saved, options));
    await expect(core.getMarketAnalysis({ ...req, snapshotVersion: 'f'.repeat(64) }))
      .rejects.toMatchObject({ code: 'SNAPSHOT_NOT_FOUND', statusCode: 404 });
    await expect(core.getMarketAnalysis({ ...req, snapshotVersion: 'malformed' }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS', statusCode: 400 });
    await expect(core.getMarketAnalysis({ ...req, divergenceRight: 0 }))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS', statusCode: 400 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    await core.close();
  });
});

describe('symbol catalog', () => {
  it('filters all 31 distinct curated markets by symbol, id, name, exchange, venue, and type', async () => {
    const core = createMarketCore();
    expect(await core.searchSymbols()).toEqual(CURATED_SYMBOLS);
    expect(new Set(CURATED_SYMBOLS.map((s) => s.marketId)).size).toBe(31);
    for (const s of CURATED_SYMBOLS) {
      expect(SymbolCatalogEntrySchema.parse(s)).toEqual(s);
      expect(s.marketId).toBe(formatMarketId(s.market));
    }
    expect(searchSymbols({ query: 'btc' })).toHaveLength(4);
    expect(searchSymbols({ query: 'BitCOin', marketType: 'perp' })).toHaveLength(2);
    expect(searchSymbols({ query: 'binance', marketType: 'spot' })).toHaveLength(10);
    expect(searchSymbols({ query: 'OKX_PERP:' })).toHaveLength(5);
    expect(searchSymbols({ venue: 'okx', marketType: 'spot' })).toHaveLength(6);
    expect(searchSymbols({ query: 'BINANCE:BTCUSDT' })).toHaveLength(1);
    expect(await core.searchSymbols({ query: 'USDT', venue: 'binance', limit: 2 })).toHaveLength(2);
    await expect(core.searchSymbols({ query: '', limit: 0 })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await core.close();
  });

  it('synthesizes custom pairs while respecting prefixes, filters, syntax, and limits', () => {
    const ids = (query: string, opts = {}) => searchSymbols({ query, ...opts }).map((s) => s.marketId);
    expect(ids('ltcusdt')).toEqual([
      'BINANCE:LTCUSDT', 'BINANCE_PERP:LTCUSDT', 'OKX:LTC-USDT', 'OKX_PERP:LTC-USDT-SWAP',
    ]);
    expect(ids('LTC_USDT', { venue: 'okx', marketType: 'spot' })).toEqual(['OKX:LTC-USDT']);
    expect(ids('  okx_perp:ltc-usdt-swap  ')).toEqual(['OKX_PERP:LTC-USDT-SWAP']);
    expect(ids('binance_perp:ltcusdt')).toEqual(['BINANCE_PERP:LTCUSDT']);
    expect(ids('OKX:LTC-USDT', { marketType: 'perp' })).toEqual([]);
    expect(ids('BINANCE:LTCUSDT', { venue: 'okx' })).toEqual([]);
    expect(ids('LTCUSDT', { limit: 1 })).toEqual(['BINANCE:LTCUSDT']);
    expect(ids('CUSDT', { venue: 'binance', limit: 1 })).toEqual(['BINANCE:CUSDT']);
    for (const invalid of ['OTHER:BTCUSDT', 'LTC/USDT', '-LTC', '??', 'A'.repeat(22)]) {
      expect(ids(invalid)).toEqual([]);
    }
  });
});

class MockSocket extends EventEmitter implements MinimalWebSocket {
  readyState = 0;
  sent: string[] = [];
  constructor(readonly url: string) { super(); }
  open() {
    this.readyState = 1;
    this.emit('open');
  }
  send(data: string) { this.sent.push(data); }
  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

function sockets() {
  const all: MockSocket[] = [];
  const createWebSocket = (url: string) => {
    const socket = new MockSocket(url);
    all.push(socket);
    return socket;
  };
  return { all, createWebSocket };
}

function row(openMs: number, close = 11) {
  return [openMs, '10', '12', '9', String(close), '1.5'];
}

function kline(openMs: number, confirmed = true, close = 11, step = minute) {
  return Buffer.from(JSON.stringify({
    e: 'kline',
    k: { t: openMs, T: openMs + step - 1, o: '10', h: '12', l: '9', c: String(close), v: '1.5', x: confirmed },
  }));
}

function events() {
  const all: LiveStreamEvent[] = [];
  return {
    emit: (event: LiveStreamEvent) => { all.push(event); },
    states: () => all.filter((e) => e.type === 'stream_status').map((e) => e.state),
    bars: () => all.filter((e) => e.type === 'live_bar'),
    all,
  };
}

function pendingResponse() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  const fetchImpl = vi.fn((_url: string, _init?: RequestInit) => promise);
  return { fetchImpl, resolve };
}

const markets: [MarketRef, Exclude<Timeframe, '1M'>, string, string?][] = [
  [binance, '1m', 'wss://stream.binance.com:9443/ws/btcusdt@kline_1m'],
  [{ ...binance, marketType: 'perp', symbol: 'btc-usdt' }, '5m', 'wss://fstream.binance.com/ws/btcusdt@kline_5m'],
  [okx, '4h', 'wss://ws.okx.com:8443/ws/v5/business', 'candle4H'],
  [{ ...okx, marketType: 'perp', symbol: 'ETHUSDT' }, '1d', 'wss://ws.okx.com:8443/ws/v5/business', 'candle1Dutc'],
];

describe('live candles', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('seeds a composite candle and replaces repeated live sub-bars without double-counting', async () => {
    const step = 15 * minute;
    let clock = start + 3 * step - 1;
    const { all, createWebSocket } = sockets();
    const fetchImpl = vi.fn(async () => Response.json([0, 1, 2].map(i => [...row(start + i * step), start + (i + 1) * step - 1])));
    const core = createMarketCore({ createWebSocket, fetchImpl, now: () => clock });
    const log = events();
    const stop = core.subscribeBars({ market: binance, timeframe: '45m', limit: 3 }, log.emit);
    await vi.advanceTimersByTimeAsync(0);
    const ws = all[0]!;
    expect(ws.url).toContain('@kline_15m');
    ws.open();
    ws.emit('message', kline(start + 2 * step, false, 12, step));
    expect(log.bars().at(-1)?.bar).toMatchObject({ openMs: start, close: 12, volume: 4.5, closed: false });
    clock++;
    ws.emit('message', kline(start + 2 * step, true, 11, step));
    expect(log.bars().at(-1)?.bar).toMatchObject({ openMs: start, close: 11, closeMs: clock, volume: 4.5, closed: true });
    stop();
    core.close();
  });

  it('completes an out-of-order composite and ignores delayed provisional ticks', async () => {
    const step = 15 * minute;
    const { all, createWebSocket } = sockets();
    const fetchImpl = async () => Response.json([[...row(start), start + step - 1]]);
    const core = createMarketCore({ createWebSocket, fetchImpl, now: () => start + 3 * step });
    const log = events();
    const stop = core.subscribeBars({ market: binance, timeframe: '45m', limit: 3 }, log.emit);
    await vi.advanceTimersByTimeAsync(0);
    const ws = all[0]!;
    ws.open();
    ws.emit('message', kline(start + 2 * step, true, 12, step));
    expect(log.bars()).toHaveLength(0);
    ws.emit('message', kline(start + step, true, 10, step));
    expect(log.bars().at(-1)?.bar).toMatchObject({ openMs: start, close: 12, volume: 4.5, closed: true });
    ws.emit('message', kline(start + 2 * step, false, 11, step));
    expect(log.bars()).toHaveLength(1);
    stop();
    core.close();
  });

  it.each(markets)('matches the REST close and snapshot hash for %j %s', async (market, timeframe, url, channel) => {
    const step = TIMEFRAME_MS[timeframe];
    let clock = start + step - 1;
    const { all, createWebSocket } = sockets();
    const data = [...row(start), '0', '0', '1'];
    const fetchImpl = vi.fn(async () => Response.json(channel
      ? { code: '0', data: [data] }
      : [[...row(start), start + step - 1]]));
    const core = createMarketCore({ createWebSocket, fetchImpl, now: () => clock, heartbeatMs: 100 });
    const log = events();
    const req = { market, timeframe, limit: 3 };
    const stop = core.subscribeBars(req, log.emit);
    expect(log.states()).toEqual(['connecting']);
    await vi.advanceTimersByTimeAsync(0);
    expect(all).toHaveLength(1);
    const ws = all[0]!;
    expect(ws.url).toBe(url);
    ws.open();
    expect(log.states()).toEqual(['connecting', 'connected']);
    const arg = { channel, instId: market.marketType === 'spot' ? 'ETH-USDT' : 'ETH-USDT-SWAP' };
    if (channel) {
      expect(JSON.parse(ws.sent[0]!)).toEqual({ op: 'subscribe', args: [arg] });
      await vi.advanceTimersByTimeAsync(200);
      expect(ws.sent.slice(1)).toEqual(['ping', 'ping']);
      ws.emit('message', 'pong');
      ws.emit('message', JSON.stringify({ event: 'subscribe', arg }));
      expect(log.all).toHaveLength(2);
    } else {
      expect(ws.sent).toEqual([]);
    }
    const update = (confirmed: boolean) => ws.emit('message', channel
      ? JSON.stringify({ arg, data: [[...row(start), '0', '0', confirmed ? '1' : '0']] })
      : kline(start, confirmed, 11, step));
    update(true);
    clock++;
    update(false);
    update(true);
    expect(log.bars().map((e) => e.bar.closed)).toEqual([false, false, true]);
    for (const event of log.all) LiveStreamEventSchema.parse(event);
    const live = log.bars().at(-1)!;
    expect(live.bar).toEqual({
      openMs: start, closeMs: start + step, open: 10, high: 12, low: 9, close: 11, volume: 1.5, closed: true,
    });
    const saved = await core.getSnapshot(live.meta.snapshotVersion);
    expect(saved?.bars).toEqual([live.bar]);
    expect(saved?.meta).toBe(live.meta);
    expect(Object.isFrozen(live.bar)).toBe(true);
    const rest = await core.getBars({ ...req, includeUnclosed: true });
    expect(live.meta.snapshotVersion).toBe(rest.meta.snapshotVersion);
    stop();
    expect(ws.readyState).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
    update(true);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(log.all).toHaveLength(5);
    expect(all).toHaveLength(1);
    await core.close();
  });

  it('shares a normalized upstream and snapshots, trims by limit, and resolves live indicators and analysis', async () => {
    const { all, createWebSocket } = sockets();
    const fetchImpl = vi.fn(async (_url: string) => Response.json([row(start, 10), row(start + minute, 10)]));
    const core = createMarketCore({ createWebSocket, fetchImpl, now: () => nowMs });
    const req = { market: binance, timeframe: '1m' as const, limit: 3 };
    const indicators = [{ kind: 'sma' as const, params: { period: 2 } }];
    const first = events();
    const second = events();
    const shorter = events();
    const stopFirst = core.subscribeBars({ ...req, indicators }, first.emit);
    const stopSecond = core.subscribeBars(req, second.emit);
    await vi.advanceTimersByTimeAsync(0);
    const ws = all[0]!;
    ws.open();
    const alias = { ...binance, symbol: 'btc_usdt' };
    const stopShorter = core.subscribeBars({ ...req, market: alias, limit: 2 }, shorter.emit);
    expect(shorter.states()).toEqual(['connected']);
    expect(all).toHaveLength(1);
    expect(new URL(fetchImpl.mock.calls[0]![0]).searchParams.get('limit')).toBe('3');
    ws.emit('message', kline(start + minute, true, 12));
    ws.emit('message', kline(start + 2 * minute));
    ws.emit('message', kline(start + 3 * minute, false, 10));
    ws.emit('message', kline(start + minute)); // stale
    ws.emit('message', kline(start + 4 * minute, true, 30)); // invalid OHLC
    expect(first.bars()).toHaveLength(3);
    expect(first.bars()[0]!.meta.barCount).toBe(2);
    const live = first.bars().at(-1)!;
    const { snapshotVersion } = live.meta;
    expect(second.bars().at(-1)!.meta).toBe(live.meta);
    expect(second.bars().at(-1)!).not.toHaveProperty('indicators');
    expect(live.meta).toMatchObject({ barCount: 3, fromMs: start + minute, hasUnclosedTail: true });
    const cached = await core.getSnapshot(snapshotVersion);
    expect(cached!.bars.map((b) => b.close)).toEqual([12, 11, 10]);
    expect(live.indicators![0]!.points.at(-1)!.values.sma).toBe(10.5);
    expect((await core.getIndicators({ snapshotVersion, indicators })).series).toEqual(live.indicators);
    expect(await core.getMarketAnalysis({ snapshotVersion, ...options }))
      .toEqual(computeMarketAnalysis(cached!, options));
    const short = shorter.bars().at(-1)!;
    expect(short.meta).toMatchObject({ market: alias, barCount: 2, fromMs: start + 2 * minute });
    expect(short.meta.snapshotVersion).toBe(buildBarSnapshot({
      ...req, market: alias, limit: 2, includeUnclosed: true,
    }, cached!.bars, nowMs).meta.snapshotVersion);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    stopFirst();
    stopFirst();
    stopShorter();
    expect(ws.readyState).toBe(1);
    ws.emit('message', kline(start + 3 * minute));
    expect(first.bars()).toHaveLength(3);
    expect(second.bars()).toHaveLength(4);
    stopSecond();
    expect(ws.readyState).toBe(3);
    expect(vi.getTimerCount()).toBe(0);
    await core.close();
    expect(await core.getSnapshot(snapshotVersion)).toBeNull();
  });

  it('extends history for a late subscriber without replacing newer live data or opening a second socket', async () => {
    const { all, createWebSocket } = sockets();
    const { fetchImpl, resolve } = pendingResponse();
    const rows = [0, 1, 2, 3].map((i) => row(start + i * minute, 10));
    fetchImpl.mockResolvedValueOnce(Response.json(rows.slice(-2)));
    const core = createMarketCore({ fetchImpl, createWebSocket, now: () => nowMs });
    const req = { market: binance, timeframe: '1m' as const };
    const first = events();
    const second = events();
    core.subscribeBars({ ...req, limit: 2 }, first.emit);
    await vi.advanceTimersByTimeAsync(0);
    const ws = all[0]!;
    ws.open();
    core.subscribeBars({ ...req, limit: 4 }, second.emit);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    ws.emit('message', kline(start + 3 * minute, true, 12));
    resolve(Response.json(rows));
    await vi.advanceTimersByTimeAsync(0);
    ws.emit('message', kline(start + 4 * minute));
    expect(all).toHaveLength(1);
    expect(first.bars().at(-1)!.meta.barCount).toBe(2);
    const saved = await core.getSnapshot(second.bars().at(-1)!.meta.snapshotVersion);
    expect(saved!.bars.map((b) => b.close)).toEqual([10, 10, 12, 11]);
    await core.close();
  });

  it('backs off to 15 seconds, resets on open, and cancels retry on the last unsubscribe', async () => {
    const { all, createWebSocket } = sockets();
    const fetchImpl = vi.fn(async () => { throw new Error('offline'); });
    const core = createMarketCore({ createWebSocket, fetchImpl });
    const log = events();
    const stop = core.subscribeBars({ ...query, market: okx }, log.emit);
    await vi.advanceTimersByTimeAsync(0);
    expect(log.states()).toEqual(['connecting', 'error']);
    expect(all).toHaveLength(1);
    for (const delay of [1_000, 2_000, 4_000, 8_000, 15_000, 15_000]) {
      const before = all.length;
      all.at(-1)!.close();
      expect(log.states().at(-1)).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(all).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(all).toHaveLength(before + 1);
    }
    const reconnected = all.at(-1)!;
    reconnected.open();
    expect(log.states().at(-1)).toBe('connected');
    reconnected.close();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(all).toHaveLength(8);
    all.at(-1)!.close();
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(all).toHaveLength(8);
    expect(reconnected.sent).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
    await core.close();
  });

  it('supports event listeners, prevents stale sockets updating a new stream, and closes every stream', async () => {
    const all: MockSocket[] = [];
    const core = createMarketCore({
      fetchImpl: async (url) => Response.json(url.includes('okx') ? { code: '0', data: [] } : []),
      createWebSocket: (url) => {
        const ws = new MockSocket(url);
        all.push(ws);
        return {
          get readyState() { return ws.readyState; },
          close: () => ws.close(), send: (data) => ws.send(data),
          addEventListener: (event, listener) => ws.on(event, listener),
        };
      },
    });
    const log = events();
    const stop = core.subscribeBars(query, log.emit);
    await vi.advanceTimersByTimeAsync(0);
    stop();
    core.subscribeBars(query, log.emit);
    core.subscribeBars({ ...query, market: okx }, log.emit);
    core.subscribeBars({ ...query, timeframe: '4h' }, log.emit);
    await vi.advanceTimersByTimeAsync(0);
    expect(all).toHaveLength(4);
    for (const ws of all.slice(1)) ws.open();
    all[0]!.emit('message', { data: kline(start).toString() });
    all[1]!.emit('message', { data: kline(start).toString() });
    expect(log.bars()).toHaveLength(1);
    all[3]!.close();
    expect(vi.getTimerCount()).toBe(2); // heartbeat and reconnect
    const count = log.all.length;
    const closed = core.close();
    expect(all.every((ws) => ws.readyState === 3)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await closed;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(log.all).toHaveLength(count);
    expect(all).toHaveLength(4);
  });

  it('validates indicators before subscribing and cannot open a socket after close during seed', async () => {
    const { all, createWebSocket } = sockets();
    const { fetchImpl, resolve } = pendingResponse();
    const core = createMarketCore({ createWebSocket, fetchImpl });
    const log = events();
    expect(() => core.subscribeBars({ ...query, indicators: [{ kind: 'rsi', params: { period: 0 } }] }, log.emit))
      .toThrow(expect.objectContaining({ code: 'INVALID_PARAMS' }));
    expect(fetchImpl).not.toHaveBeenCalled();
    core.subscribeBars(query, log.emit);
    await vi.advanceTimersByTimeAsync(0);
    await core.close();
    expect(fetchImpl.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    resolve(Response.json([row(start)]));
    await vi.advanceTimersByTimeAsync(0);
    expect(all).toHaveLength(0);
    expect(log.states()).toEqual(['connecting']);
  });
});

describe('quote polling', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('polls all four public ticker endpoints immediately, skipping individual errors and invalid data', async () => {
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.includes('FAIL')) return new Response('offline', { status: 503 });
      if (url.includes('INVALID')) return Response.json({ lastPrice: 'no price' });
      if (url.includes('okx')) {
        return Response.json({ code: '0', data: [{
          last: '9', open24h: '10', high24h: '12', low24h: '8', vol24h: '3', ts: String(start),
          volCcy24h: url.includes('SWAP') ? '0.03' : '28.30',
        }] });
      }
      return Response.json({
        lastPrice: '11', openPrice: '10', highPrice: '12', lowPrice: '9', priceChange: '1',
        priceChangePercent: '10', volume: '5.5', quoteVolume: '58.25', closeTime: start,
      });
    });
    const core = createMarketCore({ fetchImpl, quotePollMs: 1_000 });
    const onQuotes = vi.fn<(_quotes: MarketQuote[]) => void>();
    const list = markets.map(([market]) => market);
    const stop = core.subscribeQuotes([
      ...list, { ...binance, symbol: 'FAIL' }, { ...binance, symbol: 'INVALID' },
    ], onQuotes);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchImpl.mock.calls.slice(0, 4).map(([url]) => url)).toEqual([
      'https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT',
      'https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=BTCUSDT',
      'https://www.okx.com/api/v5/market/ticker?instId=ETH-USDT',
      'https://www.okx.com/api/v5/market/ticker?instId=ETH-USDT-SWAP',
    ]);
    expect(onQuotes).toHaveBeenCalledOnce();
    const quotes = onQuotes.mock.calls[0]![0];
    expect(quotes.map((q) => q.marketId)).toEqual(list.map(formatMarketId));
    expect(quotes.map(({ baseVolume, quoteVolume }) => [baseVolume, quoteVolume])).toEqual([
      [5.5, 58.25], [5.5, 58.25], [3, 28.3], [0.03, undefined],
    ]);
    for (const quote of quotes) {
      MarketQuoteSchema.parse(quote);
      expect(quote).toMatchObject(quote.market.venue === 'okx'
        ? { last: 9, open: 10, high: 12, low: 8, change: -1, changePercent: -10, volume: 3, timeMs: start }
        : { last: 11, open: 10, high: 12, low: 9, change: 1, changePercent: 10, volume: 5.5, timeMs: start });
    }
    await vi.advanceTimersByTimeAsync(999);
    expect(onQuotes).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(onQuotes).toHaveBeenCalledTimes(2);
    stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchImpl).toHaveBeenCalledTimes(12);
    expect(onQuotes).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    await core.close();
  });

  it('keeps zero turnover, omits invalid amounts, and rejects mismatched ticker symbols', async () => {
    const fetchImpl = vi.fn(async (url: string) => Response.json({
      symbol: url.includes('WRONG') ? 'ETHUSDT' : new URL(url).searchParams.get('symbol'),
      lastPrice: '10', volume: '4', quoteVolume: url.includes('ZERO') ? '0' : '-1',
    }));
    const core = createMarketCore({ fetchImpl });
    const onQuotes = vi.fn<(_quotes: MarketQuote[]) => void>();
    const stop = core.subscribeQuotes(['ZEROUSDT', 'NEGUSDT', 'WRONGUSDT'].map(symbol => ({ ...binance, symbol })), onQuotes);
    await vi.advanceTimersByTimeAsync(0);
    const batch = onQuotes.mock.calls[0]![0];
    expect(batch.map(q => [q.market.symbol, q.quoteVolume])).toEqual([['ZEROUSDT', 0], ['NEGUSDT', undefined]]);
    stop();
    await core.close();
  });

  it('shares rate limits and exchange cooldowns between tickers and bars', async () => {
    const fetchImpl = vi.fn(async () => new Response('blocked', { status: 429, headers: { 'Retry-After': '3' } }));
    const core = createMarketCore({ now: () => start, fetchImpl });
    const onQuotes = vi.fn();
    core.subscribeQuotes([binance], onQuotes);
    await vi.advanceTimersByTimeAsync(0);
    expect(onQuotes).toHaveBeenCalledWith([]);
    await expect(core.getBars(query)).rejects.toMatchObject({
      code: 'RATE_LIMITED', details: { retryAfterMs: 3_000 },
    });
    expect(fetchImpl).toHaveBeenCalledOnce();
    await core.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('gives deferred symbols a turn when the watchlist exceeds the venue burst capacity', async () => {
    const fetchImpl = vi.fn(async () => Response.json({ lastPrice: '8' }));
    const core = createMarketCore({
      fetchImpl, rateLimits: { binance: { capacity: 2, refillRate: 1 } },
    });
    const list = [binance, { ...binance, symbol: 'ETHUSDT' }, { ...binance, symbol: 'SOLUSDT' }];
    const received: string[][] = [];
    core.subscribeQuotes(list, (quotes) => received.push(quotes.map((q) => q.market.symbol)));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(received).toEqual([['BTCUSDT', 'ETHUSDT'], ['BTCUSDT', 'SOLUSDT']]);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    await core.close();
  });

  it('reserves foreground headroom so watchlist quote polling never starves bar loads', async () => {
    const fetchImpl = vi.fn(async (url: string) => (
      url.includes('/ticker/')
        ? Response.json({ lastPrice: '100' })
        : Response.json([row(start)])
    ));
    const core = createMarketCore({ fetchImpl, now: () => start });
    const symbols = Array.from({ length: 12 }, (_, i) => ({ ...binance, symbol: `SYM${i}USDT` }));
    const received: MarketQuote[][] = [];
    core.subscribeQuotes(symbols, (quotes) => received.push(quotes));
    await vi.advanceTimersByTimeAsync(0);
    // Default capacity 15 with background reserve 4 caps background quotes at 11 tokens.
    expect(received[0]).toHaveLength(11);
    const snap = await core.getBars(query);
    expect(snap.meta.barCount).toBe(1);
    await core.close();
  });

  it.each(['unsubscribe', 'close'])('aborts pending polls without overlapping or emitting after %s', async (action) => {
    const { fetchImpl, resolve } = pendingResponse();
    const core = createMarketCore({ fetchImpl });
    const onQuotes = vi.fn();
    const stop = core.subscribeQuotes([binance], onQuotes);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchImpl).toHaveBeenCalledOnce();
    if (action === 'close') await core.close();
    else stop();
    expect(fetchImpl.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    resolve(Response.json({ lastPrice: '100' }));
    await vi.advanceTimersByTimeAsync(15_000);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(onQuotes).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await core.close();
  });
});
