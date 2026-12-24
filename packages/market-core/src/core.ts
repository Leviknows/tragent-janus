import {
  GetBarsRequestSchema,
  GetIndicatorsRequestSchema,
  GetMarketAnalysisBySnapshotRequestSchema,
  GetMarketAnalysisRequestSchema,
  InspectAsOfRequestSchema,
  JanusServiceError,
  LiveMarketRequestSchema,
  SearchSymbolsRequestSchema,
  SnapshotVersionSchema,
  SubscribeBarsRequestSchema,
  SubscribeQuotesRequestSchema,
  type BarSnapshot,
  type GetBarsRequest,
  type MarketCoreService,
} from '@tragent-janus/protocol';
import type { z } from 'zod';
import { computeMarketAnalysis } from './analysis.js';
import { createListedSearch, searchSymbols } from './catalog.js';
import { createExchangeClient, type ExchangeOptions } from './exchanges.js';
import { prepareCanonicalIndicators } from './indicators.js';
import { SnapshotCache, buildBarSnapshot } from './snapshot.js';
import { createMarketStreams, type StreamOptions } from './stream.js';

export interface MarketCoreOptions extends ExchangeOptions, StreamOptions {
  maxSnapshots?: number;
}

function validate<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new JanusServiceError('INVALID_PARAMS', 'Invalid market request', 400, {
      issues: result.error.issues,
    });
  }
  return result.data;
}

export function createMarketCore(options: MarketCoreOptions = {}): Required<MarketCoreService> {
  const now = options.now ?? Date.now;
  const exchange = createExchangeClient(options);
  const listed = createListedSearch(exchange.fetchDirectory, now);
  const cache = new SnapshotCache(options.maxSnapshots);
  const pending = new Map<string, Promise<BarSnapshot>>();
  const streams = createMarketStreams({ ...options, now, cache, getBars, fetchQuote: exchange.fetchQuote });
  let closed = false;

  function ensureOpen() {
    if (closed) throw new JanusServiceError('UPSTREAM_ERROR', 'Market core is closed', 503);
  }

  async function getBars(input: GetBarsRequest): Promise<BarSnapshot> {
    ensureOpen();
    const req = validate(GetBarsRequestSchema, input);
    if (req.fromMs != null && req.toMs != null && req.fromMs > req.toMs) {
      throw new JanusServiceError('INVALID_PARAMS', 'fromMs must not exceed toMs', 400);
    }
    const key = JSON.stringify({ ...req, asOfMs: req.asOfMs ?? null });
    const existing = pending.get(key);
    if (existing) return existing;

    const startedAt = now();
    const flight = exchange.fetchBars(req, startedAt).then((bars) => {
      ensureOpen();
      const snapshot = buildBarSnapshot(req, bars, startedAt);
      cache.set(snapshot);
      return snapshot;
    });
    pending.set(key, flight);
    try {
      return await flight;
    } finally {
      pending.delete(key);
    }
  }

  return {
    getBars,
    async getMarkPrice(input) {
      ensureOpen();
      const { market } = validate(LiveMarketRequestSchema, input);
      const quote = await exchange.fetchMarkPrice(market);
      ensureOpen();
      return quote;
    },
    async getOrderBook(input) {
      ensureOpen();
      const { market } = validate(LiveMarketRequestSchema, input);
      const book = await exchange.fetchOrderBook(market);
      ensureOpen();
      return book;
    },
    async getRecentTrades(input) {
      ensureOpen();
      const { market } = validate(LiveMarketRequestSchema, input);
      const trades = await exchange.fetchRecentTrades(market);
      ensureOpen();
      return trades;
    },
    async getSnapshot(version: string) {
      return cache.get(validate(SnapshotVersionSchema, version));
    },
    async getIndicators(input) {
      const req = validate(GetIndicatorsRequestSchema, input);
      // A malformed version must not silently fall through the union to a live query.
      if ('snapshotVersion' in input && !('snapshotVersion' in req)) {
        throw new JanusServiceError('INVALID_PARAMS', 'Invalid snapshot version', 400);
      }
      const compute = prepareCanonicalIndicators(req.indicators);
      const snapshot = 'snapshotVersion' in req ? cache.get(req.snapshotVersion) : await getBars(req);
      if (!snapshot) throw new JanusServiceError('SNAPSHOT_NOT_FOUND', 'Snapshot not found', 404);
      return { meta: snapshot.meta, series: compute(snapshot) };
    },
    async getMarketAnalysis(input) {
      // A supplied version always selects the snapshot schema, even alongside a valid query.
      const req = input !== null && typeof input === 'object' && 'snapshotVersion' in input
        ? validate(GetMarketAnalysisBySnapshotRequestSchema, input)
        : validate(GetMarketAnalysisRequestSchema, input);
      const snapshot = 'snapshotVersion' in req
        ? cache.get(req.snapshotVersion)
        : await getBars({ ...req, includeUnclosed: req.asOfMs != null ? false : req.includeUnclosed });
      if (!snapshot) throw new JanusServiceError('SNAPSHOT_NOT_FOUND', 'Snapshot not found', 404);
      return computeMarketAnalysis(snapshot, req);
    },
    async searchSymbols(input) {
      ensureOpen();
      const req = validate(SearchSymbolsRequestSchema, input === undefined ? {} : input);
      if (!req.listed) return searchSymbols(req);
      const entries = await listed(req);
      ensureOpen();
      return entries;
    },
    subscribeBars(input, onEvent) {
      ensureOpen();
      return streams.subscribeBars(validate(SubscribeBarsRequestSchema, input), onEvent);
    },
    subscribeQuotes(markets, onQuotes) {
      ensureOpen();
      const req = validate(SubscribeQuotesRequestSchema, { markets });
      return streams.subscribeQuotes(req.markets, onQuotes);
    },
    async inspectAsOf(input) {
      const req = validate(InspectAsOfRequestSchema, input);
      const compute = prepareCanonicalIndicators(req.indicators);
      const snapshot = await getBars({ ...req, includeUnclosed: false });
      return { snapshot, indicators: compute(snapshot) };
    },
    async close() {
      closed = true;
      streams.close();
      exchange.close();
      pending.clear();
      cache.clear();
    },
  };
}
