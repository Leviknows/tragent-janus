import {
  JanusServiceError, parseMarketId, TIMEFRAME_MS,
  type Bar, type BarSnapshot, type LiveStreamState, type MarketRef, type Timeframe,
} from '@tragent-janus/protocol';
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

function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
  });
}

function rateLimited(error: unknown): error is JanusServiceError {
  return error instanceof JanusServiceError && error.code === 'RATE_LIMITED';
}

// Each venue has its own bucket. A closed-only history read can take two pages,
// so 300 ms between starts stays below the default eight pages per second.
export async function scanMarkets(feed: Pick<HubFeed, 'getHistory'>, list: string[],
  { at, demo, report, signal }: { at: number; demo: boolean; report: boolean; signal?: AbortSignal },
  valid: () => boolean, progress: (count: number) => void) {
  const results: ResearchRow[] = [], missing: string[] = [], limited: string[] = [], failed: string[] = [];
  const active = () => !signal?.aborted && valid();
  const timeframes = report ? ['1d'] as const : frames;
  const update = () => progress(results.length + missing.length + limited.length + failed.length);
  type Visit = { id: string; market: MarketRef };
  const queues = new Map<MarketRef['venue'], Visit[]>();
  for (const id of list) {
    try {
      const market = parseMarketId(id);
      const queue = queues.get(market.venue) ?? [];
      queue.push({ id, market });
      queues.set(market.venue, queue);
    } catch { failed.push(id); }
  }
  async function worker(queue: Visit[]) {
    let next = 0, suspended = false;
    async function read(market: MarketRef, timeframe: Timeframe) {
      for (let retry = 0; active(); retry++) {
        const delay = next - Date.now();
        if (delay > 0) await pause(delay, signal);
        if (!active()) return;
        next = demo ? 0 : Date.now() + 300;
        try {
          return await feed.getHistory(market, timeframe, demo ? null : at, 24);
        } catch (error) {
          if (!rateLimited(error)) throw error;
          const hint = error.details?.retryAfterMs;
          const backoff = Math.max(500 * 2 ** retry, typeof hint === 'number' && Number.isFinite(hint) ? hint : 0);
          next = Date.now() + backoff;
          suspended = backoff > 5000;
          if (retry === 3 || suspended) throw error;
        }
      }
    }
    for (const { id, market } of queue) {
      if (!active()) return;
      // Respect a long venue cooldown without keeping the whole watchlist waiting.
      if (suspended) {
        limited.push(id);
        update();
        continue;
      }
      try {
        const readings: Study[] = [];
        for (const timeframe of timeframes) {
          const snap = await read(market, timeframe);
          if (!snap || !active()) return;
          const value = study(snap.bars, timeframe, at, !demo);
          if (!value) break;
          readings.push(value);
        }
        if (readings.length === timeframes.length) results.push({ id, readings });
        else missing.push(id);
      } catch (error) {
        (rateLimited(error) ? limited : failed).push(id);
      }
      if (active()) update();
    }
  }
  await Promise.all(Array.from(queues.values(), worker));
  return active() ? { results, missing, limited, failed } : undefined;
}

export type ReviewAction = (prompt: string, lineId?: string) => void;
export type Rule = {
  line?: string; tolerance: number; volume: number; after: number; review?: ReviewAction;
  lastTick?: number; lastVersion?: string;
};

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

export function checkRule(rule: Rule, snapshot: BarSnapshot, now: number, state: LiveStreamState | undefined,
  line?: { fingerprint: string; target: number }) {
  const { bars, meta } = snapshot;
  const bar = bars.at(-1);
  const at = meta.generatedAtMs;
  if (state !== 'connected' || !bar || meta.asOfMs !== null || at <= (rule.lastTick ?? rule.after) ||
      now - at > 15_000 || at > now + 5000 || rule.line !== line?.fingerprint) return;
  // Consume misses too. A later timer, duplicate delivery or moving trendline
  // must never turn the same quote into a new match.
  rule.lastTick = at;
  if (rule.lastVersion === meta.snapshotVersion) return;
  rule.lastVersion = meta.snapshotVersion;
  const reading = study(bars, meta.timeframe, at);
  // Never synthesize a trigger from a candle that had closed before the rule existed.
  if (!line && !(reading && reading.at > rule.after)) return;
  if (line && (bar.openMs > at || bar.closeMs <= at || bar.closed)) return;
  const price = line ? bar.close : reading!.close;
  if (!conditionMet(reading?.ratio, rule.volume, price, rule.tolerance, line?.target)) return;
  return { price, ratio: reading?.ratio };
}
