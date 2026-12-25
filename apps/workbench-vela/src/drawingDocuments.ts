import { z } from 'zod';
import { isCrossTimeframeDrawing } from '@tragent-janus/adapter-vela';
import {
  DrawingIRSchema, DrawingStoreFileSchema, TimeframeSchema, formatMarketId,
  type DrawingIR, type MarketRef, type Timeframe,
} from '@tragent-janus/protocol';
import { drawingKey } from './market';

export type StoragePort = Pick<Storage, 'getItem' | 'setItem'>;

// Keep a failed write in this tab, without later overwriting another tab's
// newer revision when storage becomes available again.
export function createDrawingStorage(storage: () => StoragePort, warn: () => void): StoragePort {
  const drafts = new Map<string, string>();
  let warned = false;
  function unavailable() {
    if (!warned) warn();
    warned = true;
  }
  return {
    getItem(key) {
      if (drafts.has(key)) return drafts.get(key)!;
      try { return storage().getItem(key); }
      catch { unavailable(); return null; }
    },
    setItem(key, value) {
      if (!drafts.has(key)) {
        try { storage().setItem(key, value); return; }
        catch { unavailable(); }
      }
      drafts.set(key, value);
    },
  };
}

const schema = z.object({
  shared: z.array(DrawingIRSchema.refine(isCrossTimeframeDrawing)),
  local: z.partialRecord(TimeframeSchema, z.array(DrawingIRSchema)),
});
type Document = z.infer<typeof schema>;

function mergeLegacy(storage: StoragePort, market: MarketRef): Document {
  const doc: Document = { shared: [], local: {} };
  const seen = new Set<string>();
  for (const timeframe of TimeframeSchema.options) {
    const json = storage.getItem(drawingKey({ market, timeframe }));
    if (!json) continue;
    const file = DrawingStoreFileSchema.parse(JSON.parse(json));
    if (formatMarketId(file.market) !== formatMarketId(market) || file.timeframe !== timeframe) throw Error('Invalid legacy scope');
    for (const item of file.drawings) {
      if (seen.has(item.id)) item.id = crypto.randomUUID();
      seen.add(item.id);
      if (isCrossTimeframeDrawing(item)) doc.shared.push(item);
      else (doc.local[timeframe] ??= []).push(item);
    }
  }
  return doc;
}

// Keep the original revision to detect writes before a storage event arrives.
export function openDrawingDocument(storage: StoragePort, market: MarketRef, timeframe: Timeframe, demo: boolean, cellId?: string) {
  const slot = cellId ? 'cell:' + encodeURIComponent(cellId) + ':' : '';
  const key = 'janus:vela:drawings:v2:' + (demo ? 'demo:' : 'live:') + slot + formatMarketId(market);
  let revision = storage.getItem(key);
  const doc: Document = revision !== null ? schema.parse(JSON.parse(revision))
    : cellId ? { shared: [], local: {} } : mergeLegacy(storage, market);
  return {
    key,
    items: [...doc.shared, ...(doc.local[timeframe] ?? [])],
    stale: () => storage.getItem(key) !== revision,
    save(items: readonly DrawingIR[]) {
      const local = { ...doc.local, [timeframe]: items.filter(item => !isCrossTimeframeDrawing(item)) };
      const shared = items.filter(isCrossTimeframeDrawing);
      const ids = [...shared, ...Object.values(local).flat()].map(item => item.id);
      if (new Set(ids).size !== ids.length) throw Error('Duplicate drawing identity');
      const next = JSON.stringify({ shared, local });
      if (storage.getItem(key) !== revision) return false;
      if (next !== revision) storage.setItem(key, next);
      revision = next;
      return true;
    },
  };
}
