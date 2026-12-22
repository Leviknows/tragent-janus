import {
  formatMarketId,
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
