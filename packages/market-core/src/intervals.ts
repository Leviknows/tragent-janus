import { barOpen, shiftBar, type Bar, type Timeframe, type Venue } from '@tragent-janus/protocol';

// REST and live streams must use the same native candle and the same UTC buckets.
export function aggregation(venue: Venue, tf: Timeframe) {
  if (tf === '45m') return { source: '15m', count: 3 } as const;
  if (tf === '3h') return { source: '1h', count: 3 } as const;
  if (tf === '8h' && venue === 'okx') return { source: '4h', count: 2 } as const;
}

/** Input is sorted and unique. A gap invalidates its bucket, except for a forming tail. */
export function aggregateBars(bars: readonly Bar[], tf: Timeframe, now: number): Bar[] {
  const result: Bar[] = [];
  let current: Bar | undefined;
  for (const part of bars) {
    if (part.openMs > now) break;
    const openMs = barOpen(part.openMs, tf);
    const closeMs = shiftBar(openMs, tf);
    if (part.openMs === openMs) {
      current = { ...part };
    } else if (current && current.openMs === openMs && current.closeMs === part.openMs) {
      current.high = Math.max(current.high, part.high);
      current.low = Math.min(current.low, part.low);
      current.close = part.close;
      current.volume += part.volume;
      current.closed &&= part.closed;
      current.closeMs = part.closeMs;
    } else {
      current = undefined;
      continue;
    }
    if (part.closeMs === closeMs || (part.closeMs > now && closeMs > now)) {
      result.push({ ...current, closeMs, closed: current.closed && closeMs <= now });
      current = undefined;
    }
  }
  return result;
}
