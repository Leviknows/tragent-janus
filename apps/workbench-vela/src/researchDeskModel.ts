import { parseMarketId, TIMEFRAME_MS, type Bar, type BarSnapshot, type Timeframe } from '@tragent-janus/protocol';
import { z } from 'zod';
import type { HubFeed } from './hubFeed';

export const frames = ['15m', '1h', '4h'] as const;
export type ScanFilter = { trend: string; volume: number; breakout: boolean };
export type Study = NonNullable<ReturnType<typeof study>>;
export type ResearchRow = { id: string; readings: Study[] };

export function study(bars: readonly Bar[], timeframe: Timeframe, at: number, checkFreshness = true) {
  const sample = bars.filter(b => b.closed && b.closeMs <= at).slice(-21);
  const last = sample.at(-1);
  if (!last || sample.length < 21 || (checkFreshness && at - last.closeMs >= TIMEFRAME_MS[timeframe]) ||
      sample.some((b, i) => i > 0 && b.openMs !== sample[i - 1]!.closeMs)) return;
  const previous = sample.slice(0, -1);
  const volume = previous.reduce((sum, b) => sum + b.volume, 0) / 20;
  const average = (size: number) => sample.slice(-size).reduce((sum, b) => sum + b.close, 0) / size;
  const trend = Math.sign(average(5) - average(20));
  const resistance = Math.max(...previous.map(b => b.high));
  const support = Math.min(...previous.map(b => b.low));
  const breakout = last.close > resistance ? 1 : last.close < support ? -1 : 0;
  return {
    timeframe, trend, breakout, support, resistance, at: last.closeMs, close: last.close,
    ratio: volume > 0 ? last.volume / volume : undefined, change: (last.close / last.open - 1) * 100,
  };
}

export function alignment(readings: Study[]) {
  if (readings.length !== frames.length || !frames.every((f, i) => readings[i]?.timeframe === f)) return 0;
  return readings.every(r => r.trend === 1) ? 1 : readings.every(r => r.trend === -1) ? -1 : 0;
}

export function matchesScan({ readings }: ResearchRow, filter: ScanFilter) {
  const first = readings[0];
  if (!first || first.timeframe !== '15m' || readings.length !== frames.length) return false;
  const trend = alignment(readings);
  return (!filter.volume || (first.ratio ?? 0) >= filter.volume) && (!filter.breakout || first.breakout !== 0) &&
    (filter.trend === 'all' || (filter.trend === 'aligned' ? trend !== 0 : trend === Number(filter.trend)));
}

export function formatReading(row: ResearchRow) {
  const first = row.readings[0]!;
  const trend = alignment(row.readings);
  const intro = first.timeframe === '1d' ? first.change.toFixed(2) + '%' :
    (trend === 1 ? '多头共振' : trend === -1 ? '空头共振' : '分化') + ' ' +
    row.readings.map(r => r.timeframe + (r.trend > 0 ? '↑' : r.trend < 0 ? '↓' : '→')).join(' ');
  const breakout = first.breakout === 1 ? ' · 突破前高' : first.breakout === -1 ? ' · 跌破前低' : '';
  const levels = first.timeframe === '1d' ? ' · 前 20 日低 / 高 ' + first.support + ' / ' + first.resistance : '';
  return row.id + ' · ' + intro + ' · ' + first.close + ' · 量比 ' + (first.ratio?.toFixed(2) ?? '—') + breakout + levels;
}

export function dailySummary(rows: ResearchRow[]) {
  if (!rows.length) return '没有完整日线';
  const rises = rows.filter(r => r.readings[0]!.change > 0).length;
  const falls = rows.filter(r => r.readings[0]!.change < 0).length;
  const average = rows.reduce((sum, r) => sum + r.readings[0]!.change, 0) / rows.length;
  const day = new Date(rows[0]!.readings[0]!.at - 1).toISOString().slice(0, 10);
  return day + ' UTC · 涨 ' + rises + ' · 跌 ' + falls + ' · 平 ' + (rows.length - rises - falls) +
    ' · 平均 ' + average.toFixed(2) + '%';
}

const timestamp = z.number().int().nonnegative();
export const opinionSchema = z.object({
  id: z.string().min(1).max(80), revision: z.number().int().positive(), at: timestamp,
  text: z.string().trim().min(1).max(1800), invalidation: z.string().trim().max(300),
  rule: z.enum(['above', 'below', 'manual']), threshold: z.number().positive().optional(),
  expires: timestamp, price: z.number().positive(), outcome: z.enum(['open', 'confirmed', 'rejected', 'withdrawn']),
  note: z.string().trim().max(600), breachedAt: timestamp.optional(),
}).refine(x => x.expires > x.at && (x.rule === 'manual' || x.threshold != null));
export type Opinion = z.infer<typeof opinionSchema>;
export const journalSchema = z.array(opinionSchema).max(200);

export function evaluation(entry: Opinion, bars: readonly Bar[], at: number) {
  const closed = bars.filter(b => b.closed && b.closeMs <= at && b.closeMs > entry.at);
  const breach = entry.breachedAt ?? closed.find(b => b.closeMs <= entry.expires && entry.threshold != null &&
    (entry.rule === 'below' ? b.close < entry.threshold : entry.rule === 'above' && b.close > entry.threshold))?.closeMs;
  const price = closed.at(-1)?.close;
  const change = price == null ? undefined : (price / entry.price - 1) * 100;
  const status: Opinion['outcome'] | 'invalid' | 'expired' = entry.outcome !== 'open' ? entry.outcome : breach != null ? 'invalid' : at >= entry.expires ? 'expired' : 'open';
  return { status, breach, change };
}

export function conditionMet(ratio: number | undefined, volume: number, close: number, tolerance: number, target?: number) {
  return (target != null || volume > 0) && (!volume || (ratio != null && ratio >= volume)) &&
    (target == null || (target > 0 && Math.abs(close - target) / target * 100 <= tolerance + 1e-10));
}


// Share a single cutoff across all venues. Only two requests can be in flight.
export async function scanMarkets(feed: Pick<HubFeed, 'getHistory'>, list: string[],
  { at, demo, report }: { at: number; demo: boolean; report: boolean },
  valid: () => boolean, progress: (count: number) => void) {
  const results: ResearchRow[] = [], missing: string[] = [];
  let index = 0;
  async function worker() {
    while (index < list.length && valid()) {
      const id = list[index++]!;
      try {
        const market = parseMarketId(id);
        const readings = [];
        for (const timeframe of report ? ['1d' as const] : frames) {
          if (!valid()) return;
          const snap = await feed.getHistory(market, timeframe, demo ? null : at, 24);
          const value = study(snap.bars, timeframe, at, !demo);
          if (!value) throw Error('行情不完整');
          readings.push(value);
        }
        results.push({ id, readings });
      } catch { missing.push(id); }
      if (valid()) progress(results.length + missing.length);
    }
  }
  await Promise.all([worker(), worker()]);
  return valid() ? { results, missing } : undefined;
}

export type ReviewAction = (prompt: string, lineId?: string) => void;
export type Rule = { line?: string; tolerance: number; volume: number; after: number; review?: ReviewAction };

export function armRule(options: Pick<Rule, 'line' | 'volume' | 'tolerance'>, auto: boolean,
  authorize?: () => ReviewAction | undefined): Rule | undefined {
  if (!options.line && !options.volume) return;
  const run = auto ? authorize?.() : undefined;
  if (auto && !run) return;
  const rule: Rule = { ...options, after: Date.now() };
  if (run) {
    rule.review = (prompt, lineId) => {
      // Consume before dispatch, even if the request fails or a second tick arrives.
      if (!rule.review) return;
      rule.review = undefined;
      run(prompt, lineId);
    };
  }
  return rule;
}

export function checkRule(rule: Rule, snapshot: BarSnapshot, at: number, line?: { fingerprint: string; target: number }) {
  const { bars, meta } = snapshot;
  const bar = bars.at(-1);
  if (!bar || meta.asOfMs !== null || meta.generatedAtMs < rule.after || at - meta.generatedAtMs > 15_000 ||
      meta.generatedAtMs > at + 5000 || rule.line !== line?.fingerprint) return;
  const reading = study(bars, meta.timeframe, at);
  // Never synthesize a trigger from a candle that had closed before the rule existed.
  if (!line && !(reading && reading.at > rule.after)) return;
  if (line && (bar.openMs > at || bar.closeMs <= at || bar.closed)) return;
  const price = line ? bar.close : reading!.close;
  if (!conditionMet(reading?.ratio, rule.volume, price, rule.tolerance, line?.target)) return;
  return { price, ratio: reading?.ratio };
}
