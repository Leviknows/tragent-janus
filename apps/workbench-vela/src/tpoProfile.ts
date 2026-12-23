import { TIMEFRAME_MS, type Bar, type Timeframe } from '@tragent-janus/protocol';

export const TPO_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

// The most visited price row wins. Resolve ties by proximity to the profile
// midpoint and then by lower price. Rows run from low to high.
function valueArea(counts: number[]) {
  const middle = (counts.length - 1) / 2;
  let poc = 0;
  let total = 0;
  counts.forEach((count, index) => {
    total += count;
    if (count > counts[poc]! || (count === counts[poc]! && Math.abs(index - middle) < Math.abs(poc - middle))) {
      poc = index;
    }
  });
  let from = poc;
  let to = poc;
  let included = counts[poc]!;
  while (included * 10 < total * 7) {
    const lower = counts[from - 1] ?? -1;
    const upper = counts[to + 1] ?? -1;
    // Consume both rows on a tie, including empty bins across a price gap.
    if (lower >= upper) { included += lower; from--; }
    if (upper >= lower) { included += upper; to++; }
  }
  return { poc, from, to, included, total };
}

export function tpoProfile(input: readonly Bar[], timeframe: Timeframe, periods: number, bins: number) {
  if (!Number.isInteger(periods) || periods < 1 || periods > TPO_LETTERS.length ||
      !Number.isInteger(bins) || bins < 1 || bins > 100) throw new RangeError('Invalid TPO dimensions');
  const bars = input.filter(bar => bar.closed).slice(-periods);
  if (!bars.length) return null;
  const low = Math.min(...bars.map(bar => bar.low));
  const high = Math.max(...bars.map(bar => bar.high));
  const count = high === low ? 1 : bins;
  const step = (high - low) / count;
  const rows = Array.from({ length: count }, (_, index) => ({
    low: low + index * step,
    high: index === count - 1 ? high : low + (index + 1) * step,
    mid: low + (index + 0.5) * step,
    periods: [] as number[],
  }));
  // Half-open bins, with the profile high included in the final bin. Snap
  // decimal values lying exactly on a bin edge despite division round-off.
  function indexOf(price: number) {
    if (!step) return 0;
    const position = (price - low) / step;
    const edge = Math.round(position);
    const epsilon = Math.min(1e-6, 4 * Number.EPSILON * Math.max(Math.abs(price / step), count));
    return Math.min(count - 1, Math.abs(position - edge) < epsilon ? edge : Math.floor(position));
  }
  let gaps = 0;
  bars.forEach((bar, period) => {
    if (period && bar.openMs !== bars[period - 1]!.openMs + TIMEFRAME_MS[timeframe]) gaps++;
    const last = indexOf(bar.high);
    for (let i = indexOf(bar.low); i <= last; i++) rows[i]!.periods.push(period);
  });
  const area = valueArea(rows.map(row => row.periods.length));
  return {
    rows, bars, gaps, area, step, low, high,
    open: indexOf(bars[0]!.open), close: indexOf(bars.at(-1)!.close),
    val: rows[area.from]!.low, vah: rows[area.to]!.high, poc: rows[area.poc]!.mid,
  };
}
