import {
  CanonicalIndicatorRequestSchema,
  JanusServiceError,
  TIMEFRAME_MS,
  type Bar,
  type BarSnapshot,
  type CanonicalIndicatorRequest,
  type IndicatorPane,
  type IndicatorPoint,
  type IndicatorSeries,
} from '@tragent-janus/protocol';
import { z } from 'zod';

type Line = (number | null)[];

const period = z.number().int().positive();
const indicatorSchema = z.discriminatedUnion('kind', [
  CanonicalIndicatorRequestSchema.extend({
    kind: z.literal('vwap'),
    params: z.strictObject({}).prefault({}),
  }),
  CanonicalIndicatorRequestSchema.extend({
    kind: z.literal('boll'),
    params: z.strictObject({
      period: period.default(20), stdDev: z.number().positive().default(2),
    }).prefault({}),
  }),
  CanonicalIndicatorRequestSchema.extend({
    kind: z.literal('macd'),
    params: z.strictObject({
      fast: period.default(12), slow: period.default(26), signal: period.default(9),
    }).refine((p) => p.fast < p.slow, 'Expected fast < slow').prefault({}),
  }),
  CanonicalIndicatorRequestSchema.extend({
    kind: z.enum(['rsi', 'atr']),
    params: z.strictObject({ period: period.default(14) }).prefault({}),
  }),
  CanonicalIndicatorRequestSchema.extend({
    kind: z.enum(['sma', 'ema']),
    params: z.strictObject({ period: period.default(20) }).prefault({}),
  }),
  CanonicalIndicatorRequestSchema.extend({
    kind: z.literal('vegas'),
    params: z.strictObject({
      fast: period.default(12), mid: period.default(144), slow: period.default(169),
    }).refine((p) => p.fast < p.mid && p.mid < p.slow, 'Expected fast < mid < slow').prefault({}),
  }),
]);

function sma(values: number[], period: number): Line {
  let sum = 0;
  return values.map((value, i) => {
    if (i >= period) sum -= values[i - period]!;
    sum += value;
    return i + 1 < period ? null : sum / period;
  });
}

/** Seed with the first complete window, skipping leading warm-up nulls. */
function ema(values: Line, period: number, alpha = 2 / (period + 1)): Line {
  let sum = 0;
  let count = 0;
  let average: number | null = null;
  return values.map((value) => {
    if (value === null) return null;
    if (average === null) {
      sum += value;
      if (++count < period) return null;
      average = sum / period;
    } else {
      average += alpha * (value - average);
    }
    return average;
  });
}

function rma(values: Line, period: number): Line {
  return ema(values, period, 1 / period);
}

export function rsi(closes: number[], period: number): Line {
  const moves = closes.map((value, i) => i === 0 ? null : value - closes[i - 1]!);
  const gains = rma(moves.map((x) => x === null ? null : Math.max(x, 0)), period);
  const losses = rma(moves.map((x) => x === null ? null : Math.max(-x, 0)), period);
  return gains.map((gain, i) => {
    const loss = losses[i];
    if (gain == null || loss == null) return null;
    if (loss === 0) return gain === 0 ? 50 : 100;
    return 100 * gain / (gain + loss);
  });
}

function difference(left: Line, right: Line): Line {
  return left.map((a, i) => {
    const b = right[i];
    return a == null || b == null ? null : a - b;
  });
}

function boll(closes: number[], period: number, stdDev: number) {
  const middle = sma(closes, period);
  const upper: Line = [];
  const lower: Line = [];
  for (const [i, mean] of middle.entries()) {
    if (mean === null) {
      upper.push(null);
      lower.push(null);
      continue;
    }
    // Center before squaring to retain small spreads around large prices.
    let squared = 0;
    for (let j = i - period + 1; j <= i; j++) squared += (closes[j]! - mean) ** 2;
    const width = stdDev * Math.sqrt(squared / period);
    upper.push(mean + width);
    lower.push(mean - width);
  }
  return { upper, middle, lower };
}

function vwap(bars: readonly Bar[]): Line {
  let session = -1;
  let weighted = 0;
  let volume = 0;
  return bars.map((bar) => {
    const day = Math.floor(bar.openMs / TIMEFRAME_MS['1d']);
    if (session !== day) {
      session = day;
      weighted = 0;
      volume = 0;
    }
    const typical = (bar.high + bar.low + bar.close) / 3;
    weighted += typical * bar.volume;
    volume += bar.volume;
    return volume === 0 ? null : weighted / volume;
  });
}

function resolve(req: CanonicalIndicatorRequest) {
  const parsed = indicatorSchema.safeParse(req);
  if (!parsed.success) {
    throw new JanusServiceError('INVALID_PARAMS', 'Invalid indicator parameters', 400, {
      issues: parsed.error.issues,
    });
  }
  return parsed.data;
}

function compute(snapshot: BarSnapshot, { id, kind, params }: z.infer<typeof indicatorSchema>): IndicatorSeries {
  const closes = snapshot.bars.map((bar) => bar.close);

  function series(pane: IndicatorPane, lines: Record<string, Line>): IndicatorSeries {
    const columns = Object.entries(lines);
    return {
      spec: { id: id ?? kind, kind, params, source: 'canonical', pane },
      snapshotVersion: snapshot.meta.snapshotVersion,
      points: snapshot.bars.map(({ openMs }, i) => {
        const values: IndicatorPoint['values'] = {};
        for (const [key, line] of columns) values[key] = line[i] ?? null;
        return { openMs, values };
      }),
    };
  }

  switch (kind) {
    case 'vwap':
      return series('overlay', { vwap: vwap(snapshot.bars) });
    case 'atr': {
      const ranges = snapshot.bars.map(({ high, low }, i) => {
        if (!i) return high - low;
        const prev = closes[i - 1]!;
        return Math.max(high - low, Math.abs(high - prev), Math.abs(low - prev));
      });
      return series('panel', { atr: rma(ranges, params.period) });
    }
    case 'boll':
      return series('overlay', boll(closes, params.period, params.stdDev));
    case 'macd': {
      const macd = difference(ema(closes, params.fast), ema(closes, params.slow));
      const signal = ema(macd, params.signal);
      return series('panel', { macd, signal, histogram: difference(macd, signal) });
    }
    case 'rsi':
      return series('panel', { rsi: rsi(closes, params.period) });
    case 'sma':
      return series('overlay', { sma: sma(closes, params.period) });
    case 'ema':
      return series('overlay', { ema: ema(closes, params.period) });
    case 'vegas':
      return series('overlay', {
        fast: ema(closes, params.fast),
        mid: ema(closes, params.mid),
        slow: ema(closes, params.slow),
      });
  }
}

export function computeCanonicalIndicator(
  snapshot: BarSnapshot,
  req: CanonicalIndicatorRequest,
): IndicatorSeries {
  return compute(snapshot, resolve(req));
}

/** Validate all parameters before a service request can consume upstream quota. */
export function prepareCanonicalIndicators(reqs: readonly CanonicalIndicatorRequest[]) {
  const resolved = reqs.map(resolve);
  return (snapshot: BarSnapshot) => resolved.map((req) => compute(snapshot, req));
}

export function computeCanonicalIndicators(
  snapshot: BarSnapshot,
  reqs: readonly CanonicalIndicatorRequest[],
): IndicatorSeries[] {
  return prepareCanonicalIndicators(reqs)(snapshot);
}
