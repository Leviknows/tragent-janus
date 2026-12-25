import { afterEach, describe, expect, it, vi } from 'vitest';
import { JanusServiceError, parseMarketId, TIMEFRAME_MS, type Bar, type BarSnapshot, type MarketRef, type Timeframe } from '@tragent-janus/protocol';
import type { VelaAdapter } from '@tragent-janus/adapter-vela';
import type { BridgeClient } from '../bridgeClient';
import { createHubFeed, type MarketMode } from '../hubFeed';
import { localFixture } from '../localFixture';
import { deskContext } from '../researchDesk';
import { beginMarketChange } from '../reviewContext';
import {
  alignment, armRule, checkRule, conditionMet, dailySummary, evaluation, formatReading, frames, journalSchema, matchesScan,
  opinionSchema, scanMarkets, study, type Opinion,
} from '../researchDeskModel';

const at = Date.UTC(2026, 0, 1);
const list = ['BINANCE:BTCUSDT', 'OKX:ETH-USDT', 'BINANCE_PERP:BTCUSDT'];
function candles(timeframe: Timeframe, sign = 1): Bar[] {
  if (timeframe === '1M') throw Error('Fixture requires a fixed interval');
  const step = TIMEFRAME_MS[timeframe];
  return Array.from({ length: 21 }, (_, i) => {
    const openMs = at - (21 - i) * step, close = 100 + sign * i;
    return { openMs, closeMs: openMs + step, open: close - sign, high: close + .1, low: close - .1, close,
      volume: i === 20 ? 250 : 100, closed: true };
  });
}

describe('watchlist research', () => {
  afterEach(() => vi.useRealTimers());
  it('requires a full, recent, contiguous sample and excludes incomplete and future candles', () => {
    const bars = candles('15m');
    const expected = study(bars, '15m', at);
    expect(expected).toMatchObject({ trend: 1, breakout: 1, ratio: 2.5, close: 120 });
    expect(study(bars.slice(1), '15m', at)).toBeUndefined();
    expect(study(bars, '15m', at + TIMEFRAME_MS['15m'])).toBeUndefined();
    expect(study(bars, '15m', at - 1)).toBeUndefined();
    const last = bars.at(-1)!;
    expect(study([...bars, { ...last, close: 10, closed: false }, { ...last, closeMs: at + 1 }], '15m', at)).toEqual(expected);
    bars[2]!.openMs++;
    expect(study(bars, '15m', at)).toBeUndefined();
  });

  it('checks MA5/20 agreement across distinct frames, breakout and completed volume', () => {
    const readings = frames.map(f => study(candles(f, -1), f, at)!);
    const row = { id: list[0]!, readings };
    const filter = { trend: '-1', volume: 2, breakout: true };
    expect(alignment(readings)).toBe(-1);
    expect(matchesScan(row, filter)).toBe(true);
    expect(matchesScan(row, { ...filter, volume: 3 })).toBe(false);
    expect(formatReading(row)).toContain('空头共振');
    expect(alignment(readings.slice(1))).toBe(0);
    expect(alignment([readings[0]!, ...readings.slice(0, 2)])).toBe(0);
    readings[1]!.trend = 1;
    expect(matchesScan(row, filter)).toBe(false);
  });

  it('pins a common cutoff, isolates failed venues and explicitly counts flat days', async () => {
    vi.useFakeTimers({ now: at });
    const getHistory = vi.fn(async (market: MarketRef, frame: Timeframe, cutoff: number | null) => {
      expect(cutoff).toBe(at);
      if (market.venue === 'okx') throw Error('No data');
      const bars = candles(frame, market.marketType === 'spot' ? 1 : 0);
      return { bars } as BarSnapshot;
    });
    const task = scanMarkets({ getHistory }, list, { at, report: true, demo: false }, () => true, vi.fn());
    await vi.runAllTimersAsync();
    const result = await task;
    expect(result?.failed).toEqual(['OKX:ETH-USDT']);
    expect(dailySummary(result!.results)).toContain('2025-12-31 UTC · 涨 1 · 跌 0 · 平 1');
    expect(getHistory).toHaveBeenCalledTimes(3);
  });

  it('paces ten same-venue scans even when each request costs two candle pages', async () => {
    vi.useFakeTimers({ now: at });
    const ids = Array.from({ length: 10 }, (_, i) => 'BINANCE:TEST' + i + 'USDT');
    let tokens = 15, last = at, throttled = 0;
    const getHistory = vi.fn(async (_market: MarketRef, frame: Timeframe, _cutoff: number | null) => {
      tokens = Math.min(15, tokens + (Date.now() - last) * 8 / 1000);
      last = Date.now();
      if (tokens < 2) {
        throttled++;
        throw new JanusServiceError('RATE_LIMITED', 'Busy');
      }
      tokens -= 2;
      await new Promise(resolve => setTimeout(resolve, 100));
      return { bars: candles(frame) } as BarSnapshot;
    });
    const task = scanMarkets({ getHistory }, ids, { at, report: false, demo: false }, () => true, vi.fn());
    await vi.runAllTimersAsync();
    const result = await task;
    expect(result?.results).toHaveLength(10);
    expect(getHistory).toHaveBeenCalledTimes(30);
    expect(getHistory.mock.calls.every(([, , cutoff]) => cutoff === at)).toBe(true);
    expect(throttled).toBe(0);
  });

  it('honors retry delays without blocking other venues or confusing incomplete data with rate limits', async () => {
    vi.useFakeTimers({ now: at });
    let tries = 0;
    const getHistory = vi.fn(async (market: MarketRef, frame: Timeframe) => {
      if (market.venue === 'okx') return { bars: candles(frame).slice(1) } as BarSnapshot;
      if (market.marketType === 'perp' || tries++ === 0) {
        throw new JanusServiceError('RATE_LIMITED', 'Busy', 429, { retryAfterMs: 1200 });
      }
      return { bars: candles(frame) } as BarSnapshot;
    });
    const task = scanMarkets({ getHistory }, list, { at, report: true, demo: false }, () => true, vi.fn());
    await vi.advanceTimersByTimeAsync(1199);
    expect(getHistory).toHaveBeenCalledTimes(2);
    expect(getHistory.mock.calls[1]![0].venue).toBe('okx');
    await vi.runAllTimersAsync();
    const result = await task;
    expect(result?.results.map(r => r.id)).toEqual([list[0]]);
    expect(result?.missing).toEqual([list[1]]);
    expect(result?.limited).toEqual([list[2]]);
    expect(getHistory.mock.calls.filter(([m]) => m.marketType === 'perp')).toHaveLength(4);
  });

  it('skips only the venue in a long cooldown and reports the whole backlog as rate limited', async () => {
    const getHistory = vi.fn(async (market: MarketRef, frame: Timeframe) => {
      if (market.venue === 'binance') throw new JanusServiceError('RATE_LIMITED', 'Busy', 429, { retryAfterMs: 60000 });
      return { bars: candles(frame) } as BarSnapshot;
    });
    const progress = vi.fn();
    const result = await scanMarkets({ getHistory }, list, { at, report: true, demo: false }, () => true, progress);
    expect(getHistory).toHaveBeenCalledTimes(2);
    expect(progress).toHaveBeenLastCalledWith(3);
    expect(result?.limited).toEqual([list[0], list[2]]);
    expect(result?.results.map(r => r.id)).toEqual([list[1]]);
  });

  it('stops a waiting scan immediately and never retries after cancellation', async () => {
    vi.useFakeTimers({ now: at });
    const controller = new AbortController();
    const getHistory = vi.fn().mockRejectedValue(new JanusServiceError('RATE_LIMITED', 'Busy'));
    const progress = vi.fn();
    const task = scanMarkets({ getHistory }, list.slice(0, 1),
      { at, report: false, demo: false, signal: controller.signal }, () => true, progress);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await vi.runAllTimersAsync();
    expect(await task).toBeUndefined();
    expect(Date.now()).toBe(at + 10);
    expect(getHistory).toHaveBeenCalledOnce();
    expect(progress).not.toHaveBeenCalled();
  });

  it('invalidates late work and starts no further reads after entering replay', async () => {
    let mode: MarketMode = 'live';
    const rpc = vi.fn(async () => localFixture(parseMarketId(list[0]!), '15m', 24, at));
    const feed = createHubFeed({ rpc }, () => mode);
    const progress = vi.fn();
    const pending = scanMarkets(feed, list, { at, report: false, demo: false }, () => mode === 'live', progress);
    mode = 'replay';
    feed.reset();
    expect(await pending).toBeUndefined();
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(progress).not.toHaveBeenCalled();
  });

  it('uses fixtures with no RPC calls for demo screening', async () => {
    const rpc = vi.fn();
    const result = await scanMarkets(createHubFeed({ rpc }, () => 'offline'), list,
      { at: at + 1e10, report: false, demo: true }, () => true, vi.fn());
    expect(result?.results).toHaveLength(3);
    expect(result!.results.every(r => r.readings.length === 3)).toBe(true);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('pauses on replay, stale snapshots, disconnected markets and other grid cells', async () => {
    const snapshot = await localFixture(parseMarketId(list[0]!), '1h');
    const chart = { market: { symbol: list[0], timeframe: '60' }, data: { canonicalSymbol: (id: string) => id } };
    let active = true, replay = false, connected = true, mode: MarketMode = 'live';
    const adapter = {
      getWorkspace: () => ({ active: { id: 'a', chart: active ? chart : {} } }),
      getReplayState: () => ({ active: replay, asOfMs: replay ? at : null }),
      getGridLayout: () => '1', getChart: () => chart, getCurrentSnapshot: () => snapshot,
    } as unknown as VelaAdapter;
    const bridge = { isConnected: () => connected } as BridgeClient;
    const read = () => deskContext({ adapter, bridge, getMode: () => mode });
    expect(read()?.target).toBe('1/a/BINANCE:BTCUSDT/1h/live');
    const complete = beginMarketChange(adapter, 1);
    expect(read()).toBeUndefined();
    complete();
    expect(read()?.target).toBe('1/a/BINANCE:BTCUSDT/1h/live');
    replay = true;
    expect(read()).toBeUndefined();
    replay = false;
    active = false;
    expect(read()).toBeUndefined();
    active = true;
    connected = false;
    expect(read()).toBeUndefined();
    mode = 'offline';
    expect(read()?.demo).toBe(true);
    snapshot.meta.asOfMs = at;
    expect(read()).toBeUndefined();
  });
});

describe('private review and revisions', () => {
  const baseline: Opinion = {
    id: 'thesis', revision: 1, at: at - 5 * TIMEFRAME_MS['1h'], text: 'support', invalidation: 'below 83',
    rule: 'below', threshold: 83, expires: at + 10, price: 85, outcome: 'open', note: '',
  };
  it('combines proximity with volume and refuses missing evidence', () => {
    expect(conditionMet(2, 2, 100.5, .5, 100)).toBe(true);
    expect(conditionMet(undefined, 2, 100.5, .5, 100)).toBe(false);
    expect(conditionMet(2, 2, 100.6, .5, 100)).toBe(false);
    expect(conditionMet(2, 2, 100, .5)).toBe(true);
    expect(conditionMet(undefined, 0, 100, .5)).toBe(false);
  });
  it('requires valid thresholds and does not mutate earlier outcomes on revision', () => {
    const revision = { ...baseline, revision: 2, outcome: 'withdrawn' };
    const saved = journalSchema.parse([revision, baseline]);
    expect(saved[1]?.outcome).toBe('open');
    expect(evaluation(saved[0]!, [], at).status).toBe('withdrawn');
    expect(opinionSchema.safeParse({ ...baseline, threshold: undefined }).success).toBe(false);
    expect(opinionSchema.safeParse({ ...baseline, expires: baseline.at }).success).toBe(false);
  });
  it('respects expiration, ignores forming candles and preserves a breach after it leaves the chart', () => {
    const bars = candles('1h', -1);
    const evaluationAt = evaluation(baseline, bars, at);
    expect(evaluationAt.status).toBe('invalid');
    expect(evaluationAt.breach).toBe(at - 2 * TIMEFRAME_MS['1h']);
    expect(evaluationAt.change).toBeLessThan(0);
    expect(evaluation({ ...baseline, breachedAt: evaluationAt.breach }, [], at + 20).status).toBe('invalid');
    expect(evaluation({ ...baseline, expires: evaluationAt.breach! - 1 }, bars, at).status).toBe('expired');
    expect(evaluation(baseline, bars.map(b => ({ ...b, closed: false })), at).status).toBe('open');
    expect(evaluation(baseline, bars, evaluationAt.breach! - 1).status).toBe('open');
  });
});


describe('one-shot review authorization', () => {
  const options = { line: 'unchanged', volume: 0, tolerance: .5 };
  it('does not seek permission in manual mode and does not arm on declined consent', () => {
    const authorize = vi.fn();
    expect(armRule(options, false, authorize)?.review).toBeUndefined();
    expect(authorize).not.toHaveBeenCalled();
    expect(armRule(options, true, authorize)).toBeUndefined();
    expect(authorize).toHaveBeenCalledOnce();
    expect(armRule(options, true)).toBeUndefined();
  });
  it('consumes permission before calling the approved callback and never retries it', () => {
    const action = vi.fn(() => { throw Error('Disconnected'); });
    const rule = armRule(options, true, () => action)!;
    const request = rule.review!;
    expect(() => request('Check', 'visible-line')).toThrow('Disconnected');
    request('Duplicate', 'visible-line');
    expect(action).toHaveBeenCalledOnce();
    expect(action).toHaveBeenCalledWith('Check', 'visible-line');
    expect(rule.review).toBeUndefined();
  });
  it('requires a fresh tick and unchanged line, rejecting old, missing and replayed evidence', async () => {
    const snapshot = await localFixture(parseMarketId(list[0]!), '1h', 30);
    const rule = { ...options, after: at - 10 };
    const line = { fingerprint: options.line, target: 99 };
    snapshot.bars.push({ openMs: at, closeMs: at + 3600000, open: 100, close: 99, high: 100, low: 98, volume: 42, closed: false });
    expect(checkRule(rule, snapshot, at, 'connected', { ...line, fingerprint: 'edited' })).toBeUndefined();
    expect(checkRule(rule, snapshot, at, 'connected')).toBeUndefined();
    expect(checkRule(rule, snapshot, at + 16000, 'connected', line)).toBeUndefined();
    expect(checkRule({ ...rule, after: at + 1 }, snapshot, at, 'connected', line)).toBeUndefined();
    expect(checkRule(rule, snapshot, at, 'connected', line)?.price).toBe(99);
    snapshot.meta.asOfMs = at;
    expect(checkRule({ ...options, after: at - 10 }, snapshot, at, 'connected', line)).toBeUndefined();
  });
  it('never reuses a quote as the trendline moves or accepts a disconnected, repeated or out-of-order tick', async () => {
    const snapshot = await localFixture(parseMarketId(list[0]!), '1h', 30);
    snapshot.bars.push({ openMs: at, closeMs: at + 3600000, open: 100, close: 100, high: 100, low: 98, volume: 42, closed: false });
    const rule = { ...options, tolerance: .1, after: at - 10 };
    const line = { fingerprint: options.line, target: 99.95 };
    for (const state of [undefined, 'connecting', 'reconnecting', 'disconnected', 'error'] as const) {
      expect(checkRule(rule, snapshot, at, state, line)).toBeUndefined();
    }
    expect(checkRule(rule, snapshot, at, 'connected', { ...line, target: 99.85 })).toBeUndefined();
    expect(checkRule(rule, snapshot, at + 5000, 'connected', line)).toBeUndefined();
    snapshot.meta.generatedAtMs = at + 5000;
    expect(checkRule(rule, snapshot, at + 5000, 'connected', line)).toBeUndefined();
    snapshot.meta.snapshotVersion = 'f'.repeat(64);
    snapshot.meta.generatedAtMs = at - 1;
    expect(checkRule(rule, snapshot, at + 5000, 'connected', line)).toBeUndefined();
    snapshot.meta.generatedAtMs = at + 6000;
    expect(checkRule(rule, snapshot, at + 6000, 'connected', line)?.price).toBe(100);
  });
  it('requires a newly completed candle for a volume-only rule', async () => {
    const snapshot = await localFixture(parseMarketId(list[0]!), '1h', 21);
    snapshot.bars = candles('1h');
    const rule = { volume: 2, tolerance: 0, after: at - 1 };
    expect(checkRule({ ...rule, after: at }, snapshot, at, 'connected')).toBeUndefined();
    expect(checkRule(rule, snapshot, at, 'connected')).toEqual({ price: 120, ratio: 2.5 });
  });
});
