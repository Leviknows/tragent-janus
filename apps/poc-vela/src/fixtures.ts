import type { OHLCV } from '@luxalgo/vela';
import {
  TIMEFRAME_MS,
  type Bar,
  type BarSnapshot,
  type Gap,
  type IndicatorSeries,
} from '@tragent-janus/protocol';

const HOUR_MS = TIMEFRAME_MS['1h'];
const BASE_TIME_MS = Date.UTC(2025, 0, 1, 0, 0, 0);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export function generateJanusBars(
  symbol: string,
  count: number,
  seed: number,
  startPrice: number,
  gapIndices: ReadonlySet<number> = new Set(),
): Bar[] {
  const rand = mulberry32(seed + symbol.length * 131);
  const bars: Bar[] = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const openMs = BASE_TIME_MS + i * HOUR_MS;
    const closeMs = openMs + HOUR_MS;
    const drift = (rand() - 0.495) * (startPrice * 0.012);
    const volSpread = (0.002 + rand() * 0.01) * price;
    const open = Number(price.toFixed(2));
    const close = Number(Math.max(1, open + drift).toFixed(2));
    const high = Number((Math.max(open, close) + rand() * volSpread).toFixed(2));
    const low = Number(Math.max(0.5, Math.min(open, close) - rand() * volSpread).toFixed(2));
    const volume = Number((100 + rand() * 2500).toFixed(2));
    price = close;
    if (gapIndices.has(i)) continue;
    bars.push({
      openMs,
      closeMs,
      open,
      high,
      low,
      close,
      volume,
      closed: true,
    });
  }
  return bars;
}

export function toVelaBars(bars: readonly Bar[]): OHLCV[] {
  return bars.map((b) => ({
    time: b.openMs,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
  }));
}

export interface CanonicalPocBundle {
  snapshot: BarSnapshot;
  indicators: IndicatorSeries[];
  updatedSnapshot: BarSnapshot;
  updatedIndicators: IndicatorSeries[];
}

function sma(values: readonly number[], period: number): Array<number | null> {
  let sum = 0;
  return values.map((v, i) => {
    if (i >= period) sum -= values[i - period]!;
    sum += v;
    return i + 1 < period ? null : sum / period;
  });
}

function ema(values: readonly (number | null)[], period: number, alpha = 2 / (period + 1)): Array<number | null> {
  let sum = 0;
  let count = 0;
  let avg: number | null = null;
  return values.map((v) => {
    if (v === null) return null;
    if (avg === null) {
      sum += v;
      if (++count < period) return null;
      avg = sum / period;
    } else {
      avg += alpha * (v - avg);
    }
    return avg;
  });
}

function buildFallbackIndicators(bars: readonly Bar[], snapshotVersion: string): IndicatorSeries[] {
  const closes = bars.map((b) => b.close);
  const ema20 = ema(closes, 20);
  const sma50 = sma(closes, 50);
  const vFast = ema(closes, 12);
  const vMid = ema(closes, 144);
  const vSlow = ema(closes, 169);
  const mid = sma(closes, 20);
  const upper = mid.map((m, i) => {
    if (m === null) return null;
    let sq = 0;
    for (let j = i - 19; j <= i; j++) sq += (closes[j]! - m) ** 2;
    return m + 2 * Math.sqrt(sq / 20);
  });
  const lower = mid.map((m, i) => {
    if (m === null) return null;
    let sq = 0;
    for (let j = i - 19; j <= i; j++) sq += (closes[j]! - m) ** 2;
    return m - 2 * Math.sqrt(sq / 20);
  });
  let session = -1;
  let weighted = 0;
  let volSum = 0;
  const vwap = bars.map((b) => {
    const day = Math.floor(b.openMs / TIMEFRAME_MS['1d']);
    if (session !== day) {
      session = day;
      weighted = 0;
      volSum = 0;
    }
    weighted += ((b.high + b.low + b.close) / 3) * b.volume;
    volSum += b.volume;
    return volSum === 0 ? null : weighted / volSum;
  });
  const moves = closes.map((v, i) => (i === 0 ? null : v - closes[i - 1]!));
  const gains = ema(moves.map((x) => (x === null ? null : Math.max(x, 0))), 14, 1 / 14);
  const losses = ema(moves.map((x) => (x === null ? null : Math.max(-x, 0))), 14, 1 / 14);
  const rsi14 = gains.map((g, i) => {
    const l = losses[i];
    if (g == null || l == null) return null;
    if (l === 0) return g === 0 ? 50 : 100;
    return (100 * g) / (g + l);
  });
  const mFast = ema(closes, 12);
  const mSlow = ema(closes, 26);
  const macdLine = mFast.map((a, i) => (a == null || mSlow[i] == null ? null : a - mSlow[i]!));
  const signalLine = ema(macdLine, 9);
  const histogram = macdLine.map((a, i) => (a == null || signalLine[i] == null ? null : a - signalLine[i]!));
  const tr = bars.map((b, i) =>
    i === 0 ? b.high - b.low : Math.max(b.high - b.low, Math.abs(b.high - closes[i - 1]!), Math.abs(b.low - closes[i - 1]!)),
  );
  const atr14 = ema(tr, 14, 1 / 14);

  const mk = (
    id: string,
    kind: string,
    pane: 'overlay' | 'panel',
    params: Record<string, number>,
    cols: Record<string, Array<number | null>>,
  ): IndicatorSeries => ({
    spec: { id, kind, params, source: 'canonical', pane },
    snapshotVersion,
    points: bars.map((b, i) => {
      const values: Record<string, number | null> = {};
      for (const [k, arr] of Object.entries(cols)) values[k] = arr[i] ?? null;
      return { openMs: b.openMs, values };
    }),
  });

  return [
    mk('ema-20', 'ema', 'overlay', { period: 20 }, { ema: ema20 }),
    mk('sma-50', 'sma', 'overlay', { period: 50 }, { sma: sma50 }),
    mk('vegas', 'vegas', 'overlay', { fast: 12, mid: 144, slow: 169 }, { fast: vFast, mid: vMid, slow: vSlow }),
    mk('boll', 'boll', 'overlay', { period: 20, stdDev: 2 }, { upper, middle: mid, lower }),
    mk('vwap', 'vwap', 'overlay', {}, { vwap }),
    mk('rsi-14', 'rsi', 'panel', { period: 14 }, { rsi: rsi14 }),
    mk('macd', 'macd', 'panel', { fast: 12, slow: 26, signal: 9 }, { macd: macdLine, signal: signalLine, histogram }),
    mk('atr-14', 'atr', 'panel', { period: 14 }, { atr: atr14 }),
  ];
}

export function buildFallbackCanonicalBundle(): CanonicalPocBundle {
  const gaps: Gap[] = [{ fromMs: BASE_TIME_MS + 100 * HOUR_MS, toMs: BASE_TIME_MS + 101 * HOUR_MS, missingBars: 2 }];
  const bars = generateJanusBars('BTCUSDT', 260, 4001, 62_000, new Set([100, 101]));
  const last = bars[bars.length - 1]!;
  const updatedBars = bars.slice(0, -1).concat({
    ...last,
    close: Number((last.close + 25).toFixed(2)),
    high: Math.max(last.high, Number((last.close + 25).toFixed(2))),
    volume: Number((last.volume + 50).toFixed(2)),
    closed: false,
  });
  const v1 = '1'.repeat(64);
  const v2 = '2'.repeat(64);
  const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;
  const snapshot: BarSnapshot = {
    meta: {
      snapshotVersion: v1,
      market,
      timeframe: '1h',
      fromMs: bars[0]!.openMs,
      toMs: last.closeMs,
      asOfMs: null,
      barCount: bars.length,
      hasUnclosedTail: false,
      gaps,
      generatedAtMs: last.closeMs,
    },
    bars,
  };
  const updatedSnapshot: BarSnapshot = {
    meta: {
      ...snapshot.meta,
      snapshotVersion: v2,
      hasUnclosedTail: true,
    },
    bars: updatedBars,
  };
  return {
    snapshot,
    indicators: buildFallbackIndicators(bars, v1),
    updatedSnapshot,
    updatedIndicators: buildFallbackIndicators(updatedBars, v2),
  };
}
