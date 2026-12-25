import { createHash } from 'node:crypto';
import {
  BarSnapshotSchema,
  JanusServiceError,
  TIMEFRAME_MS, shiftBar,
  canonicalizeSnapshotInput,
  type Bar,
  type BarSnapshot,
  type Gap,
  type GetBarsRequest,
  type SnapshotVersion,
  type Timeframe,
} from '@tragent-janus/protocol';

function month(ms: number) {
  const date = new Date(ms);
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
}

/** Both bounds identify missing bar opens, inclusive. */
export function detectGaps(bars: readonly Bar[], timeframe: Timeframe): Gap[] {
  const gaps: Gap[] = [];
  for (let i = 1; i < bars.length; i++) {
    const start = bars[i - 1]!.openMs;
    const end = bars[i]!.openMs;
    const missingBars = (timeframe === '1M' ? month(end) - month(start)
      : Math.ceil((end - start) / TIMEFRAME_MS[timeframe])) - 1;
    if (missingBars > 0) gaps.push({
      fromMs: shiftBar(start, timeframe), toMs: shiftBar(start, timeframe, missingBars), missingBars,
    });
  }
  return gaps;
}

/** Range bounds select bar opens. Replay additionally requires an elapsed close. */
export function truncateBarsForRequest(
  bars: readonly Bar[],
  timeframe: Timeframe,
  req: Pick<GetBarsRequest, 'limit' | 'fromMs' | 'toMs' | 'asOfMs' | 'includeUnclosed'>,
  nowMs: number,
): Bar[] {
  const cutoff = Math.min(req.asOfMs ?? nowMs, nowMs);
  const selected = bars.filter((bar) => {
    if (req.fromMs != null && bar.openMs < req.fromMs) return false;
    if (req.toMs != null && bar.openMs > req.toMs) return false;
    if (req.includeUnclosed === false && !bar.closed) return false;
    if (req.asOfMs != null || req.includeUnclosed === false) {
      return bar.closeMs <= cutoff && shiftBar(bar.openMs, timeframe) <= cutoff;
    }
    return true;
  }).slice(-req.limit);
  return req.asOfMs == null ? selected : selected.map((bar) => ({ ...bar, closed: true }));
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function buildBarSnapshot(
  req: GetBarsRequest,
  source: readonly Bar[],
  nowMs: number,
): BarSnapshot {
  const { market, timeframe } = req;
  const asOfMs = req.asOfMs ?? null;
  const bars = truncateBarsForRequest(source, timeframe, req, nowMs);
  const gaps = detectGaps(bars, timeframe);
  const canonical = canonicalizeSnapshotInput({ market, timeframe, asOfMs, bars, gaps });
  const snapshot = BarSnapshotSchema.safeParse({
    meta: {
      market,
      timeframe,
      asOfMs,
      fromMs: bars[0]?.openMs ?? 0,
      toMs: bars.at(-1)?.openMs ?? 0,
      barCount: bars.length,
      hasUnclosedTail: bars.at(-1)?.closed === false,
      gaps,
      generatedAtMs: nowMs,
      snapshotVersion: createHash('sha256').update(canonical).digest('hex'),
    },
    bars,
  });
  if (!snapshot.success) throw new JanusServiceError('UPSTREAM_ERROR', 'Invalid bar snapshot', 502);
  // Zod has already cloned the data, so freezing cannot affect caller-owned objects.
  return deepFreeze(snapshot.data);
}

/** Insertion order tracks recency, with the oldest entry first. */
export class SnapshotCache {
  private readonly entries = new Map<SnapshotVersion, BarSnapshot>();

  constructor(private readonly maxEntries = 500) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new JanusServiceError('INVALID_PARAMS', 'maxEntries must be a positive integer', 400);
    }
  }

  get(version: SnapshotVersion): BarSnapshot | null {
    const snapshot = this.entries.get(version);
    if (!snapshot) return null;
    this.entries.delete(version);
    this.entries.set(version, snapshot);
    return snapshot;
  }

  set(snapshot: BarSnapshot): void {
    const entry = Object.isFrozen(snapshot) ? snapshot : BarSnapshotSchema.parse(snapshot);
    const { snapshotVersion } = entry.meta;
    this.entries.delete(snapshotVersion);
    this.entries.set(snapshotVersion, deepFreeze(entry));
    if (this.entries.size > this.maxEntries) {
      this.entries.delete(this.entries.keys().next().value!);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}
