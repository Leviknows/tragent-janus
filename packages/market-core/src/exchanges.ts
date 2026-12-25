import {
  BarSchema,
  JanusServiceError,
  MarketQuoteSchema,
  OrderBookSchema,
  RecentTradesSchema,
  shiftBar, barOpen,
  formatMarketId,
  type Bar,
  type GetBarsRequest,
  type MarketQuote,
  type MarketRef,
  type MarketType,
  type OrderBook,
  type RecentTrades,
  type Timeframe,
  type Venue,
} from '@tragent-janus/protocol';
import { aggregateBars, aggregation } from './intervals.js';
import { VenueRateLimiter, type RateLimits } from './rateLimiter.js';

export function normalizeBinanceSymbol(symbol: string): string {
  const pair = symbol.trim().toUpperCase().replace(/[-_]/g, '');
  if (!pair) throw new JanusServiceError('INVALID_PARAMS', 'Empty Binance symbol', 400);
  return pair;
}

export function normalizeOkxSymbol(symbol: string, marketType: MarketType): string {
  const raw = symbol.trim().toUpperCase().replace(/_/g, '-').replace(/-SWAP$/, '');
  const pair = raw.includes('-') ? raw : raw.replace(/^(.+?)(USDT|USDC|USD|BTC|ETH|EUR)$/, '$1-$2');
  if (!/^[^-\s]+-[^-\s]+$/.test(pair)) {
    throw new JanusServiceError('INVALID_PARAMS', 'Expected an OKX base-quote symbol', 400);
  }
  return marketType === 'perp' ? pair + '-SWAP' : pair;
}

function upstream(message: string): JanusServiceError {
  return new JanusServiceError('UPSTREAM_ERROR', message, 502);
}

function numeric(value: unknown): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  throw upstream('Invalid numeric field');
}

/** REST and WS use the same exclusive close, regardless of the venue's last trade time. */
export function parseCandle(
  row: unknown[], timeframe: Timeframe, effectiveNowMs: number, confirmed: boolean,
): Bar {
  const openMs = numeric(row[0]);
  const closeMs = shiftBar(openMs, timeframe);
  const result = BarSchema.safeParse({
    openMs,
    closeMs,
    open: numeric(row[1]),
    high: numeric(row[2]),
    low: numeric(row[3]),
    close: numeric(row[4]),
    volume: numeric(row[5]),
    closed: confirmed && closeMs <= effectiveNowMs,
  });
  if (!result.success) throw upstream('Invalid OHLCV candle');
  return result.data;
}

function parseRows(venue: Venue, rows: unknown, timeframe: Timeframe, effectiveNowMs: number): Bar[] {
  if (!Array.isArray(rows)) throw upstream('Expected candle rows');
  const byTime = new Map<number, Bar>();
  for (const row of rows) {
    if (!Array.isArray(row)) throw upstream('Expected a candle array');
    const confirm = venue === 'okx' ? row[8] : '1';
    if (confirm !== '0' && confirm !== '1') throw upstream('Invalid OKX confirmation flag');
    const bar = parseCandle(row, timeframe, effectiveNowMs, confirm === '1');
    byTime.set(bar.openMs, bar);
  }
  return Array.from(byTime.values()).sort((a, b) => a.openMs - b.openMs);
}

export function parseBinanceKlines(rows: unknown, timeframe: Timeframe, effectiveNowMs: number): Bar[] {
  return parseRows('binance', rows, timeframe, effectiveNowMs);
}

export function parseOkxCandles(rows: unknown, timeframe: Timeframe, effectiveNowMs: number): Bar[] {
  return parseRows('okx', rows, timeframe, effectiveNowMs);
}

export interface ExchangeOptions {
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  rateLimits?: RateLimits;
}

function binanceUrl(req: GetBarsRequest, limit: number, nowMs: number, endMs?: number): URL {
  const url = new URL(req.market.marketType === 'spot'
    ? 'https://api.binance.com/api/v3/klines'
    : 'https://fapi.binance.com/fapi/v1/klines');
  url.searchParams.set('symbol', normalizeBinanceSymbol(req.market.symbol));
  url.searchParams.set('interval', req.timeframe);
  url.searchParams.set('limit', String(limit));
  // With startTime Binance pages forward. For a wider window fetch the newest
  // page by endTime alone and enforce the lower bound during truncation.
  if (req.fromMs != null && (endMs ?? nowMs) < shiftBar(req.fromMs, req.timeframe, limit)) {
    url.searchParams.set('startTime', String(req.fromMs));
  }
  if (endMs != null) url.searchParams.set('endTime', String(endMs));
  return url;
}

const okxIntervals: Partial<Record<Timeframe, string>> = {
  '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '30m': '30m',
  '1h': '1H', '2h': '2H', '4h': '4H', '6h': '6Hutc', '12h': '12Hutc',
  '1d': '1Dutc', '1w': '1Wutc', '1M': '1Mutc',
};

export function okxInterval(tf: Timeframe): string {
  const code = okxIntervals[tf];
  if (!code) throw upstream('Expected a native OKX interval');
  return code;
}

function isOkxHistorical(timeframe: Timeframe, nowMs: number, endMs?: number): boolean {
  return endMs != null && endMs < shiftBar(nowMs, timeframe, -1);
}

function okxUrl(req: GetBarsRequest, limit: number, nowMs: number, endMs?: number): URL {
  const historical = isOkxHistorical(req.timeframe, nowMs, endMs);
  const url = new URL(historical
    ? 'https://www.okx.com/api/v5/market/history-candles'
    : 'https://www.okx.com/api/v5/market/candles');
  url.searchParams.set('instId', normalizeOkxSymbol(req.market.symbol, req.market.marketType));
  url.searchParams.set('bar', okxInterval(req.timeframe));
  url.searchParams.set('limit', String(limit));
  // OKX "after" means strictly older than this timestamp.
  if (endMs != null) url.searchParams.set('after', String(endMs + 1));
  return url;
}

function tickerUrl({ venue, marketType, symbol }: MarketRef): URL {
  if (venue === 'okx') {
    const url = new URL('https://www.okx.com/api/v5/market/ticker');
    url.searchParams.set('instId', normalizeOkxSymbol(symbol, marketType));
    return url;
  }
  const url = new URL(marketType === 'spot'
    ? 'https://api.binance.com/api/v3/ticker/24hr'
    : 'https://fapi.binance.com/fapi/v1/ticker/24hr');
  url.searchParams.set('symbol', normalizeBinanceSymbol(symbol));
  return url;
}

function liveMarketUrl({ venue, marketType, symbol }: MarketRef, feed: 'depth' | 'trades'): URL {
  if (venue === 'okx') {
    const url = new URL(feed === 'depth'
      ? 'https://www.okx.com/api/v5/market/books'
      : 'https://www.okx.com/api/v5/market/trades');
    url.searchParams.set('instId', normalizeOkxSymbol(symbol, marketType));
    if (feed === 'depth') url.searchParams.set('sz', '20');
    else url.searchParams.set('limit', '100');
    return url;
  }
  const url = new URL(marketType === 'spot'
    ? 'https://api.binance.com/api/v3/' + feed
    : 'https://fapi.binance.com/fapi/v1/' + feed);
  url.searchParams.set('symbol', normalizeBinanceSymbol(symbol));
  url.searchParams.set('limit', feed === 'depth' ? '20' : '100');
  return url;
}

function parseOrderBook(market: MarketRef, payload: unknown, receivedAtMs: number): OrderBook {
  const okx = market.venue === 'okx';
  const row = okx && Array.isArray(payload) ? payload[0] : payload;
  if (!row || typeof row !== 'object') throw upstream('Invalid order book');
  const book = row as Record<string, unknown>;
  function levels(side: unknown) {
    if (!Array.isArray(side) || side.length > 20) throw upstream('Invalid order book side');
    // OKX appends two extra fields (reserved and order count).
    return side.map(level => Array.isArray(level) ? level.slice(0, 2) : level);
  }
  const result = OrderBookSchema.safeParse({
    market, receivedAtMs,
    eventMs: okx ? numeric(book.ts) : market.marketType === 'perp' ? numeric(book.E) : null,
    bids: levels(book.bids), asks: levels(book.asks),
  });
  if (!result.success) throw upstream('Invalid order book');
  return result.data;
}

function parseTrades(market: MarketRef, payload: unknown, receivedAtMs: number): RecentTrades {
  if (!Array.isArray(payload) || payload.length > 100) throw upstream('Invalid trade sample');
  const instId = market.venue === 'okx' ? normalizeOkxSymbol(market.symbol, market.marketType) : null;
  const trades = payload.map(row => {
    if (!row || typeof row !== 'object') throw upstream('Invalid trade');
    if (instId) {
      if (row.instId !== instId) throw upstream('Mismatched trade market');
      return { id: row.tradeId, timeMs: numeric(row.ts), side: row.side, price: row.px, size: row.sz };
    }
    if (!Number.isSafeInteger(row.id) || typeof row.isBuyerMaker !== 'boolean') {
      throw upstream('Invalid trade identifier or direction');
    }
    return {
      id: String(row.id), timeMs: row.time, side: row.isBuyerMaker ? 'sell' : 'buy',
      price: row.price, size: row.qty,
    };
  });
  const result = RecentTradesSchema.safeParse({ market, receivedAtMs, trades });
  if (!result.success) throw upstream('Invalid trade sample');
  return result.data;
}

function parseQuote(market: MarketRef, payload: unknown, nowMs: number): MarketQuote {
  const okx = market.venue === 'okx';
  const row = okx && Array.isArray(payload) ? payload[0] : payload;
  if (!row || typeof row !== 'object') throw upstream('Invalid ticker');
  const ticker: Record<string, unknown> = row;
  const instrument = okx ? ticker.instId : ticker.symbol;
  if (instrument != null && instrument !== (okx
    ? normalizeOkxSymbol(market.symbol, market.marketType) : normalizeBinanceSymbol(market.symbol))) {
    throw upstream('Mismatched ticker market');
  }
  const optional = (value: unknown) => value == null || value === '' ? undefined : numeric(value);
  const volume = optional(okx ? ticker.vol24h : ticker.volume);
  const swap = okx && market.marketType === 'perp';
  // OKX volCcy24h changes denomination between spots (quote currency)
  // and swaps (base currency). vol24h on swaps counts contracts.
  const raw = okx ? ticker.volCcy24h : ticker.quoteVolume;
  const parsed = typeof raw === 'number' || (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw)) ? Number(raw) : NaN;
  const amount = Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  const last = numeric(okx ? ticker.last : ticker.lastPrice);
  const open = optional(okx ? ticker.open24h : ticker.openPrice);
  const change = optional(ticker.priceChange) ?? (open == null ? undefined : last - open);
  const changePercent = optional(ticker.priceChangePercent)
    ?? (open && change != null ? change / open * 100 : undefined);
  return MarketQuoteSchema.parse({
    marketId: formatMarketId(market), market, last, open, change, changePercent,
    high: optional(okx ? ticker.high24h : ticker.highPrice),
    low: optional(okx ? ticker.low24h : ticker.lowPrice),
    volume, baseVolume: swap ? amount : volume, quoteVolume: swap ? undefined : amount,
    timeMs: optional(okx ? ticker.ts : ticker.closeTime) ?? nowMs,
  });
}

export function createExchangeClient({
  fetchImpl = fetch, now = Date.now, rateLimits,
}: ExchangeOptions = {}) {
  const limiter = new VenueRateLimiter(rateLimits, now);
  const pages = new Map<string, Promise<unknown>>();
  const controller = new AbortController();

  // Two distinct windows can share a REST page. Only the raw rows are
  // shared, since each caller still has its own clock and replay cutoff.
  function getPage(venue: Venue, url: URL, background = false): Promise<unknown> {
    const existing = pages.get(url.href);
    if (existing) return existing;
    const signal = background
      ? AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)])
      : controller.signal;
    const page = loadPage(venue, url, signal, background).finally(() => pages.delete(url.href));
    pages.set(url.href, page);
    return page;
  }

  async function loadPage(
    venue: Venue, url: URL, signal = controller.signal, background = false,
  ): Promise<unknown> {
    signal.throwIfAborted();
    limiter.acquire(venue, background);
    try {
      const response = await fetchImpl(url.href, { redirect: 'error', signal });
      if (response.status === 429 || response.status === 418) {
        void response.body?.cancel().catch(() => {});
        limiter.onRateLimit(venue, response.headers.get('Retry-After'));
      }
      const payload: unknown = await response.json();
      if (venue === 'okx') {
        if (!payload || typeof payload !== 'object' || !('code' in payload)) {
          throw upstream('Invalid OKX response');
        }
        if (payload.code === '50011' || payload.code === 50011) {
          limiter.onRateLimit(venue, response.headers.get('Retry-After'));
        }
        if (!response.ok || payload.code !== '0' || !('data' in payload)) {
          throw upstream('OKX market request failed');
        }
        return payload.data;
      }
      if (!response.ok) throw upstream(`Binance HTTP ${response.status}`);
      return payload;
    } catch (error) {
      if (error instanceof JanusServiceError) throw error;
      throw upstream(`Unable to load ${venue} market data`);
    }
  }

  async function fetchDirectory(venue: Venue, type: MarketType) {
    const url = new URL(venue === 'okx' ? 'https://www.okx.com/api/v5/public/instruments'
      : type === 'perp' ? 'https://fapi.binance.com/fapi/v1/exchangeInfo'
        : 'https://api.binance.com/api/v3/exchangeInfo');
    if (venue === 'okx') url.searchParams.set('instType', type === 'spot' ? 'SPOT' : 'SWAP');
    else if (type === 'spot') url.searchParams.set('showPermissionSets', 'false');
    return getPage(venue, url, true);
  }

  async function fetchQuote(market: MarketRef, signal: AbortSignal): Promise<MarketQuote> {
    const payload = await loadPage(market.venue, tickerUrl(market), signal, true);
    return parseQuote(market, payload, now());
  }

  async function fetchMarkPrice(market: MarketRef): Promise<MarketQuote> {
    if (market.marketType !== 'perp') throw new JanusServiceError('INVALID_PARAMS', 'Expected a perpetual market', 400);
    const okx = market.venue === 'okx';
    const url = new URL(okx ? 'https://www.okx.com/api/v5/public/mark-price' : 'https://fapi.binance.com/fapi/v1/premiumIndex');
    const symbol = okx ? normalizeOkxSymbol(market.symbol, 'perp') : normalizeBinanceSymbol(market.symbol);
    if (okx) url.searchParams.set('instType', 'SWAP');
    url.searchParams.set(okx ? 'instId' : 'symbol', symbol);
    const payload = await getPage(market.venue, url, true);
    const row = okx && Array.isArray(payload) ? payload[0] : payload;
    if (!row || typeof row !== 'object' || (okx ? row.instId : row.symbol) !== symbol) throw upstream('Invalid mark instrument');
    const result = MarketQuoteSchema.safeParse({
      marketId: formatMarketId(market), market, last: numeric(okx ? row.markPx : row.markPrice),
      timeMs: numeric(okx ? row.ts : row.time),
    });
    if (!result.success || result.data.last <= 0 || result.data.timeMs > now() + 5000) throw upstream('Invalid mark price');
    return result.data;
  }

  async function fetchOrderBook(market: MarketRef): Promise<OrderBook> {
    const payload = await getPage(market.venue, liveMarketUrl(market, 'depth'), true);
    return parseOrderBook(market, payload, now());
  }

  async function fetchRecentTrades(market: MarketRef): Promise<RecentTrades> {
    const payload = await getPage(market.venue, liveMarketUrl(market, 'trades'), true);
    return parseTrades(market, payload, now());
  }

  async function fetchBars(req: GetBarsRequest, nowMs = now()): Promise<Bar[]> {
    const effectiveNowMs = Math.min(req.asOfMs ?? nowMs, nowMs);
    const group = aggregation(req.market.venue, req.timeframe);
    if (group) {
      const { timeframe, toMs } = req;
      // Range bounds select opens, but a replay cutoff must cover an entire
      // composite candle. Do not fetch the unfinished bucket in closed-only mode.
      const closedOnly = req.asOfMs != null || !req.includeUnclosed;
      let end = toMs == null ? undefined : Math.min(effectiveNowMs, shiftBar(barOpen(toMs, timeframe), timeframe) - 1);
      if (closedOnly) end = Math.min(end ?? Infinity, barOpen(effectiveNowMs, timeframe) - 1);
      const parts = await fetchNative({
        ...req, timeframe: group.source, toMs: end,
        limit: (req.limit + (closedOnly ? 0 : 1)) * group.count, includeUnclosed: true,
      }, nowMs, 300);
      return aggregateBars(parts, timeframe, effectiveNowMs);
    }
    return fetchNative(req, nowMs, 100);
  }

  async function fetchNative(req: GetBarsRequest, nowMs: number, historyPageSize: number): Promise<Bar[]> {
    const effectiveNowMs = Math.min(req.asOfMs ?? nowMs, nowMs);
    let endMs = req.asOfMs == null ? req.toMs : Math.min(req.toMs ?? Infinity, effectiveNowMs);
    const { venue, marketType } = req.market;
    const byTime = new Map<number, Bar>();
    let target = req.limit;
    while (byTime.size < target && (endMs == null || endMs >= (req.fromMs ?? 0))) {
      // Use larger history pages for composites, which need up to 3x the native bars.
      const pageSize = venue === 'okx'
        ? (isOkxHistorical(req.timeframe, nowMs, endMs) ? historyPageSize : 300)
        : (marketType === 'spot' ? 1000 : 1500);
      const limit = Math.min(pageSize, target - byTime.size);
      const url = venue === 'okx'
        ? okxUrl(req, limit, nowMs, endMs)
        : binanceUrl(req, limit, nowMs, endMs);
      const rows = await getPage(venue, url);
      const page = parseRows(venue, rows, req.timeframe, effectiveNowMs);
      // A forming tail must not consume the last slot of a closed-only query.
      if (!byTime.size && (req.asOfMs != null || !req.includeUnclosed) && page.at(-1)?.closed === false) {
        target++;
      }
      for (const bar of page) byTime.set(bar.openMs, bar);
      // A deployment serving the older 100-row limit is not necessarily exhausted.
      if (page.length < limit) {
        if (venue !== 'okx' || page.length !== 100) break;
        historyPageSize = 100;
      }
      const oldest = page[0]!.openMs;
      if (endMs != null && oldest > endMs) break;
      endMs = oldest - 1;
    }
    return Array.from(byTime.values()).sort((a, b) => a.openMs - b.openMs);
  }

  return { fetchBars, fetchDirectory, fetchQuote, fetchMarkPrice, fetchOrderBook, fetchRecentTrades, close: () => controller.abort() };
}

export function createExchangeFetcher(options: ExchangeOptions = {}) {
  return createExchangeClient(options).fetchBars;
}
