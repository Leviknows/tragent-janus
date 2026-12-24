import { TIMEFRAME_MS, type Bar, type MarketQuote, type SymbolCatalogEntry } from '@tragent-janus/protocol';

const day = TIMEFRAME_MS['1d'];
export type QuoteMap = ReadonlyMap<string, MarketQuote>;
export type MarketSort = 'symbol' | 'last' | 'changePercent' | 'amplitude';
export interface HubFilter {
  query: string;
  venue: string;
  type: string;
  favorites?: ReadonlySet<string>;
  sort?: { key: MarketSort; order: 'asc' | 'desc' };
}

export function amplitude(quote?: MarketQuote) {
  if (quote?.high == null || quote.low == null || quote.high < quote.low || !quote.open || quote.open < 0) return;
  return 100 * (quote.high - quote.low) / quote.open;
}

export function marketRows(catalog: readonly SymbolCatalogEntry[], quotes: QuoteMap, filter: HubFilter) {
  const query = filter.query.trim().toUpperCase().replace(/[-_\s/]/g, '');
  const result = catalog.filter(({ marketId, market, description, exchange }) =>
    (!filter.favorites || filter.favorites.has(marketId)) &&
    (!filter.venue || filter.venue === market.venue) && (!filter.type || filter.type === market.marketType) &&
    (!query || [marketId, description, exchange].some(s => s.toUpperCase().replace(/[-_\s/]/g, '').includes(query))),
  );
  if (!filter.sort) return result;
  const { key, order } = filter.sort;
  const dir = order === 'asc' ? 1 : -1;
  const value = (id: string, field: Exclude<MarketSort, 'symbol'>) =>
    field === 'amplitude' ? amplitude(quotes.get(id)) : quotes.get(id)?.[field];
  return result.sort((a, b) => {
    if (key === 'symbol') return dir * a.market.symbol.localeCompare(b.market.symbol);
    const x = value(a.marketId, key);
    const y = value(b.marketId, key);
    // Keep unavailable quotes at the end in either direction.
    if (x == null || y == null) return Number(x == null) - Number(y == null);
    return dir * (x - y);
  });
}

export function breadth(rows: readonly SymbolCatalogEntry[], quotes: QuoteMap) {
  const values = rows.map(({ marketId }) => quotes.get(marketId)?.changePercent)
    .filter((n): n is number => n != null && Number.isFinite(n)).sort((a, b) => a - b);
  const count = values.length;
  const up = values.filter(n => n > 0).length;
  const down = values.filter(n => n < 0).length;
  const median = count ? (values[(count - 1) >> 1]! + values[count >> 1]!) / 2 : null;
  return { count, up, down, flat: count - up - down, median };
}

// A missing day cannot serve as the previous close for a daily return.
export function closedPrices(bars: readonly Bar[]) {
  const prices = new Map<number, number>();
  for (const { closed, openMs, close } of bars) {
    if (closed && openMs % day === 0 && close > 0 && Number.isFinite(close)) prices.set(openMs, close);
  }
  return prices;
}

export function dailySeries(prices: ReadonlyMap<number, number>, end: number, days: number) {
  const start = end - days * day;
  const baseline = prices.get(start);
  let peak = 0, worst = 0;
  const returns: (number | null)[] = [];
  const gains = Array.from({ length: days + 1 }, (_, i) => {
    const time = start + day * i;
    const close = prices.get(time);
    const previous = prices.get(time - day);
    if (i) returns.push(close && previous ? close / previous - 1 : null);
    if (!baseline || !close) return null;
    peak = Math.max(peak, close);
    worst = Math.min(worst, 100 * (close / peak - 1));
    return 100 * (close / baseline - 1);
  });
  return {
    start, end, gains, returns, gain: gains.at(-1) ?? null,
    drawdown: gains.includes(null) ? null : worst,
  };
}

export function correlation(a: readonly (number | null)[], b: readonly (number | null)[]) {
  let n = 0, meanA = 0, meanB = 0, aa = 0, bb = 0, ab = 0;
  a.forEach((x, i) => {
    const y = b[i];
    if (x == null || y == null) return;
    n++;
    const dx = x - meanA, dy = y - meanB;
    meanA += dx / n;
    meanB += dy / n;
    aa += dx * (x - meanA);
    bb += dy * (y - meanB);
    ab += dx * (y - meanB);
  });
  return { n, value: n >= 3 && aa > 0 && bb > 0 ? Math.max(-1, Math.min(1, ab / Math.sqrt(aa * bb))) : null };
}

// The map compares USDT amounts only. Native 24h volume for OKX swaps
// counts contracts and is never a fallback for the amount of base currency.
export function turnoverDetail(quote?: MarketQuote) {
  if (!quote) return;
  const { venue, marketType, symbol } = quote.market;
  const swap = venue === 'okx' && marketType === 'perp';
  const pair = swap ? symbol.replace(/-SWAP$/, '') : symbol;
  if (!/^[A-Z0-9]+-?USDT$/.test(pair)) return;
  if (quote.quoteVolume != null) {
    if (Number.isFinite(quote.quoteVolume) && quote.quoteVolume >= 0) {
      return { value: quote.quoteVolume, estimated: false };
    }
    return;
  }
  const base = quote.baseVolume ?? (swap ? undefined : quote.volume);
  if (base == null || base < 0 || !(quote.last > 0)) return;
  const value = base * quote.last;
  if (Number.isFinite(value)) return { value, estimated: true };
}

export function turnover(quote?: MarketQuote) {
  return turnoverDetail(quote)?.value;
}

export function moveBucket(move?: number) {
  return move == null ? '暂无报价' : move > 0 ? '上涨' : move < 0 ? '下跌' : '平盘';
}

export const researchColumns = {
  change: '单日涨跌', ratio: '量比', spark: '30 日走势', week: '7 日', month: '30 日',
  quarter: '90 日', half: '6 个月', ytd: '年初至今', year: '1 年', highGap: '距 52 周高点', drawdown: '1 年回撤',
};
export type ResearchField = keyof typeof researchColumns;
export const columnIds = Object.keys(researchColumns) as ResearchField[];

export function readColumns(value: unknown) {
  if (!Array.isArray(value)) return [...columnIds];
  const order = [...new Set(value.filter((key): key is ResearchField => columnIds.includes(key)))];
  return order.length ? order : [...columnIds];
}

// Calendar periods use the last day of the target month if necessary.
export function periodDays(end: number, period: string): number {
  const stamp = new Date(end);
  const year = stamp.getUTCFullYear(), month = stamp.getUTCMonth();
  if (period === 'ytd') return (end - Date.UTC(year, 0, 0)) / day;
  if (period !== 'year' && period !== 'half') return Number(period);
  const from = month - (period === 'year' ? 12 : 6);
  return (end - Date.UTC(year, from, Math.min(stamp.getUTCDate(), new Date(Date.UTC(year, from + 1, 0)).getUTCDate()))) / day;
}

export function researchMetrics(bars: readonly Bar[], end: number) {
  const prices = closedPrices(bars);
  const indexed = new Map(bars.filter(b => b.closed && prices.has(b.openMs)).map(b => [b.openMs, b]));
  const last = indexed.get(end);
  const previous = Array.from({ length: 20 }, (_, i) => indexed.get(end - (i + 1) * day)?.volume);
  const mean = previous.reduce<number>((sum, v) => sum + (v ?? NaN), 0) / previous.length;
  const high = Math.max(...Array.from({ length: 364 }, (_, i) => indexed.get(end - i * day)?.high ?? NaN));
  const month = dailySeries(prices, end, 30);
  const year = dailySeries(prices, end, periodDays(end, 'year'));
  const change = (count: number) => dailySeries(prices, end, count).gain;
  return {
    change: change(1), week: change(7), month: month.gain, quarter: change(90),
    half: change(periodDays(end, 'half')), ytd: change(periodDays(end, 'ytd')),
    year: year.gain, drawdown: year.drawdown, daily: dailySeries(prices, end, 5).returns,
    highGap: last && high > 0 ? 100 * (last.close / high - 1) : null,
    ratio: last && mean > 0 ? last.volume / mean : null,
    spark: month.gains.includes(null) ? [] : month.gains as number[],
  };
}

export function equalWeightFiveDays(series: readonly (readonly (number | null)[])[]) {
  const complete = series.filter(path => path.length === 5 && !path.includes(null));
  if (!complete.length) return { gain: null, count: 0 };
  let equity = 1;
  for (let i = 0; i < 5; i++) equity *= 1 + complete.reduce((sum, path) => sum + path[i]!, 0) / complete.length;
  return { gain: (equity - 1) * 100, count: complete.length };
}

// Only rank a day when the entire comparison set has a price. Ties share rank
// but do not count as outright leads.
export function ranks(lines: readonly { gains: readonly (number | null)[] }[]) {
  const last = lines.map(line => line.gains.at(-1) ?? null);
  const leads = lines.map(() => 0);
  let samples = 0;
  if (lines.length > 1) for (let i = 1; i < lines[0]!.gains.length; i++) {
    const values = lines.map(line => line.gains[i]);
    if (values.some(value => value == null)) continue;
    samples++;
    const high = Math.max(...values as number[]);
    const winner = values.indexOf(high);
    if (winner === values.lastIndexOf(high)) leads[winner] = leads[winner]! + 1;
  }
  return last.map((value, i) => ({
    rank: last.includes(null) || value == null ? null : 1 + last.filter(v => v! > value).length,
    leads: leads[i]!, samples,
  }));
}

export type NumericField = Exclude<ResearchField, 'spark'>;
export type ResearchBounds = Map<NumericField, [number | null, number | null]>;
type Metrics = ReturnType<typeof researchMetrics>;

export function withinBounds(stats: Metrics | undefined, bounds: ResearchBounds) {
  for (const [field, [lo, hi]] of bounds) {
    const x = stats?.[field];
    if (x == null || !Number.isFinite(x) || (lo != null && x < lo) || (hi != null && x > hi)) return false;
  }
  return true;
}

export const moveBands = ['≤ −5%', '−5 至 −2%', '−2 至 0%', '平盘', '0 至 2%', '2 至 5%', '≥ 5%'];
export function bandOf(value: number | null | undefined) {
  if (value == null || !Number.isFinite(value)) return -1;
  return value <= -5 ? 0 : value <= -2 ? 1 : value < 0 ? 2 : value === 0 ? 3 : value < 2 ? 4 : value < 5 ? 5 : 6;
}

export function distribution(changes: (number | null | undefined)[]) {
  const counts = moveBands.map(() => 0);
  const values: number[] = [];
  for (const x of changes) {
    const i = bandOf(x);
    if (i < 0 || x == null) continue;
    counts[i] = counts[i]! + 1;
    values.push(x);
  }
  values.sort((a, b) => a - b);
  const n = values.length;
  return { counts, n, median: n ? (values[(n - 1) >> 1]! + values[n >> 1]!) / 2 : null };
}

// All intervals are UTC and end at the last completed day. A missing
// session must never be silently replaced by the nearest trading day.
export function instrumentDetails(bars: readonly Bar[], end: number) {
  const dayMap = new Map(bars.filter(b => b.closed && b.openMs % day === 0 &&
    b.closeMs === b.openMs + day && b.openMs <= end && b.close > 0).map(b => [b.openMs, b]));
  const last = dayMap.get(end);
  function windowEnding(through: number, length: number) {
    const rows: Bar[] = [];
    for (let i = 0; i < length; i++) {
      const bar = dayMap.get(through - i * day);
      if (!bar) return;
      rows.push(bar);
    }
    return rows;
  }
  const sample = windowEnding(end, 364);
  const low = sample ? Math.min(...sample.map(b => b.low)) : null;
  const high = sample ? Math.max(...sample.map(b => b.high)) : null;
  const position = low != null && high != null && high > low && last ? 100 * (last.close - low) / (high - low) : null;
  const next = new Date(end + day);
  const sunday = end - ((next.getUTCDay() + 6) % 7) * day;
  const monthEnd = Date.UTC(next.getUTCFullYear(), next.getUTCMonth(), 0);
  const period = (name: string, through: number, size: number) => {
    const rows = windowEnding(through, size);
    const start = rows?.at(-1)?.open;
    return {
      name,
      change: rows && start && start > 0 ? (rows[0]!.close / start - 1) * 100 : null,
      range: rows ? Math.max(...rows.map(b => b.high)) - Math.min(...rows.map(b => b.low)) : null,
    };
  };
  const periods = [period('昨日', end, 1), period('上周', sunday, 7),
    period('上月', monthEnd, new Date(monthEnd).getUTCDate())];
  const averages = [5, 20, 50, 200].map(length => {
    const rows = windowEnding(end, length);
    const before = dayMap.get(end - length * day);
    const sma = rows ? rows.reduce((total, row) => total + row.close, 0) / length : null;
    return {
      length, sma, slope: before && last && rows ? (last.close - before.close) / length : null,
      distance: sma && last ? (last.close / sma - 1) * 100 : null,
    };
  });
  return { last, low, high, position, periods, averages };
}

export function sessionGauge(bar: Bar, now: number) {
  if (bar.openMs % day || bar.closeMs !== bar.openMs + day || now < bar.openMs || now >= bar.closeMs ||
      bar.closed || bar.open <= 0) return;
  return {
    position: bar.high > bar.low ? (bar.close - bar.low) / (bar.high - bar.low) : null,
    gain: (bar.close / bar.open - 1) * 100, remaining: Math.ceil((bar.closeMs - now) / 60_000),
    elapsed: (now - bar.openMs) / day,
  };
}
