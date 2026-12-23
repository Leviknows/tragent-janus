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
