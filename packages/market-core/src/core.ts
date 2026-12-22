import {
  GetBarsRequestSchema,
  GetIndicatorsRequestSchema,
  InspectAsOfRequestSchema,
  JanusServiceError,
  SnapshotVersionSchema,
  type BarSnapshot,
  type GetBarsRequest,
  type MarketCoreService,
} from '@tragent-janus/protocol';
import type { z } from 'zod';
import { createExchangeFetcher, type ExchangeOptions } from './exchanges.js';
import { prepareCanonicalIndicators } from './indicators.js';
import { SnapshotCache, buildBarSnapshot } from './snapshot.js';

export interface MarketCoreOptions extends ExchangeOptions {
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
  const fetchBars = createExchangeFetcher(options);
  const cache = new SnapshotCache(options.maxSnapshots);
  const pending = new Map<string, Promise<BarSnapshot>>();

  async function getBars(input: GetBarsRequest): Promise<BarSnapshot> {
    const req = validate(GetBarsRequestSchema, input);
    if (req.fromMs != null && req.toMs != null && req.fromMs > req.toMs) {
      throw new JanusServiceError('INVALID_PARAMS', 'fromMs must not exceed toMs', 400);
    }
    const key = JSON.stringify({ ...req, asOfMs: req.asOfMs ?? null });
    const existing = pending.get(key);
    if (existing) return existing;

    const startedAt = now();
    const flight = fetchBars(req, startedAt).then((bars) => {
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
    async inspectAsOf(input) {
      const req = validate(InspectAsOfRequestSchema, input);
      const compute = prepareCanonicalIndicators(req.indicators);
      const snapshot = await getBars({ ...req, includeUnclosed: false });
      return { snapshot, indicators: compute(snapshot) };
    },
    async close() {
      await Promise.allSettled(pending.values());
      cache.clear();
    },
  };
}
