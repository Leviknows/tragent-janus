import {
  formatMarketId, JanusServiceError, type MarketType, type Venue,
  parseMarketId,
  type MarketRef,
  type SearchSymbolsRequest,
  type SymbolCatalogEntry,
} from '@tragent-janus/protocol';
import { normalizeBinanceSymbol, normalizeOkxSymbol } from './exchanges.js';

const binance = ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'SUI'];
const okx = ['BTC', 'ETH', 'SOL', 'OKB', 'XRP', 'DOGE'];
const markets = [
  { venue: 'binance', marketType: 'spot', bases: binance },
  { venue: 'binance', marketType: 'perp', bases: binance },
  { venue: 'okx', marketType: 'spot', bases: okx },
  { venue: 'okx', marketType: 'perp', bases: okx.filter((base) => base !== 'OKB') },
] as const;
const names: Record<string, string> = {
  BTC: 'Bitcoin', ETH: 'Ethereum', SOL: 'Solana', BNB: 'BNB', OKB: 'OKB', XRP: 'XRP',
  DOGE: 'Dogecoin', ADA: 'Cardano', AVAX: 'Avalanche', LINK: 'Chainlink', SUI: 'Sui',
};

function entry({ venue, marketType, symbol }: MarketRef, description = symbol): SymbolCatalogEntry {
  const market = {
    venue, marketType,
    symbol: venue === 'okx' ? normalizeOkxSymbol(symbol, marketType) : normalizeBinanceSymbol(symbol),
  };
  return {
    marketId: formatMarketId(market), market, type: 'crypto',
    exchange: venue === 'okx' ? 'OKX' : 'Binance',
    description: `${description} (${marketType === 'perp' ? 'Perpetual' : 'Spot'})`,
  };
}

export const CURATED_SYMBOLS: readonly SymbolCatalogEntry[] = markets.flatMap(
  ({ venue, marketType, bases }) => bases.map((base) =>
    entry({ venue, marketType, symbol: base + 'USDT' }, `${names[base]} / Tether`)),
);

export function searchSymbols(req: Partial<SearchSymbolsRequest> = {}): SymbolCatalogEntry[] {
  const query = req.query?.trim().toUpperCase() ?? '';
  const limit = req.limit ?? 40;
  const matches = ({ venue, marketType }: Pick<MarketRef, 'venue' | 'marketType'>) =>
    (!req.venue || req.venue === venue) && (!req.marketType || req.marketType === marketType);
  const results = CURATED_SYMBOLS.filter(({ market, marketId, description, exchange }) =>
    matches(market) && [marketId, market.symbol, description, exchange]
      .some((field) => field.toUpperCase().includes(query)));

  // A full pair such as CUSDT can also be a substring of a curated symbol (BTCUSDT).
  const exact = results.some(({ marketId, market }) => marketId === query || market.symbol === query);
  const custom = !results.length || (!exact && /^.+USDT$/.test(query));
  if (custom && /^(?:(?:BINANCE|OKX)(?:_PERP)?:)?[A-Z0-9][A-Z0-9_-]{2,20}$/.test(query)) {
    const { venue, marketType, symbol } = parseMarketId(query);
    const candidates = query.includes(':') ? [{ venue, marketType }] : markets;
    const additions: SymbolCatalogEntry[] = [];
    for (const candidate of candidates) {
      if (!matches(candidate)) continue;
      if (/[-_]SWAP$/.test(symbol) && (candidate.venue !== 'okx' || candidate.marketType !== 'perp')) continue;
      try {
        const item = entry({ ...candidate, symbol });
        if (results.some((result) => result.marketId === item.marketId)) continue;
        additions.push(CURATED_SYMBOLS.find((s) => s.marketId === item.marketId) ?? item);
      } catch {
        // A compact ticker without a recognizable quote cannot be split into an OKX pair.
      }
    }
    results.unshift(...additions);
  }
  return results.slice(0, limit);
}

// Only actively listed USDT pairs supported by the existing candle providers.
// Reject instrument/route mismatches and never trust upstream text as a label.
function parseDirectory(venue: Venue, marketType: MarketType, raw: unknown) {
  const rows = venue === 'okx' ? raw : raw && typeof raw === 'object' && 'symbols' in raw ? raw.symbols : null;
  if (!Array.isArray(rows) || rows.length > 30_000) throw new JanusServiceError('UPSTREAM_ERROR', 'Invalid directory', 502);
  const unique = new Map<string, SymbolCatalogEntry>();
  const perp = marketType === 'perp';
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const okx = venue === 'okx';
    const symbol = okx ? row.instId : row.symbol;
    if (typeof symbol !== 'string') continue;
    const base = okx ? symbol.split('-')[0] : row.baseAsset;
    if (typeof base !== 'string' || !/^[A-Z0-9]{1,26}$/.test(base)) continue;
    let tick: unknown;
    if (okx) {
      if (symbol !== base + (perp ? '-USDT-SWAP' : '-USDT') || row.state !== 'live' ||
        row.instType !== (perp ? 'SWAP' : 'SPOT') || (perp ? row.settleCcy : row.quoteCcy) !== 'USDT') continue;
      tick = row.tickSz;
    } else {
      if (symbol !== base + 'USDT' || row.quoteAsset !== 'USDT' || row.status !== 'TRADING' ||
        (perp ? row.contractType !== 'PERPETUAL' : row.isSpotTradingAllowed !== true)) continue;
      tick = Array.isArray(row.filters) ? row.filters.find((f: { filterType?: string }) => f?.filterType === 'PRICE_FILTER')?.tickSize : null;
    }
    const result = entry({ venue, marketType, symbol }, (names[base] ?? base) + ' / Tether');
    if (typeof tick === 'string' && /^\d+(\.\d+)?$/.test(tick) && Number(tick) > 0) {
      const digits = tick.split('.')[1]?.replace(/0+$/, '').length ?? 0;
      if (digits <= 12) result.pricePrecision = digits;
    }
    unique.set(symbol, result);
  }
  if (!unique.size) throw new JanusServiceError('UPSTREAM_ERROR', 'No supported listings', 502);
  return [...unique.values()].sort((a, b) => a.marketId.localeCompare(b.marketId));
}

export function createListedSearch(fetch: (venue: Venue, type: MarketType) => Promise<unknown>, now: () => number) {
  // Four independent cache keys. A bad route does not poison other exchanges
  // or invalidate ordinary local searches. Failed responses are retriable.
  const cache = new Map<string, { expires: number; data: Promise<SymbolCatalogEntry[]> }>();
  return async ({ venue, marketType, query, limit }: SearchSymbolsRequest) => {
    if (!venue || !marketType) throw new JanusServiceError('INVALID_PARAMS', 'Directory route required', 400);
    const id = venue + ':' + marketType;
    let hit = cache.get(id);
    if (!hit || hit.expires <= now()) {
      const data = fetch(venue, marketType).then(raw => parseDirectory(venue, marketType, raw));
      hit = { expires: now() + 300_000, data };
      cache.set(id, hit);
      data.catch(() => { if (cache.get(id) === hit) cache.delete(id); });
    }
    const term = query.toUpperCase().replace(/[-_/\s]/g, '');
    const entries = await hit.data;
    const result = term ? entries.filter(x => (x.marketId + ' ' + x.description).toUpperCase()
      .replace(/[-_/\s]/g, '').includes(term)) : entries;
    return result.slice(0, limit).map(x => ({ ...x, market: { ...x.market } }));
  };
}
