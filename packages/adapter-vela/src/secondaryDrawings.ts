import type { SerializedDrawing, Vela } from '@luxalgo/vela';
import { ZodError } from 'zod';
import { filterDrawingsForReplay, type DrawingIR } from '@tragent-janus/protocol';
import { drawingIrToSerialized, serializedToDrawingIr } from './drawingsStore.js';

type Layer = { scope: string; item: DrawingIR; doc: SerializedDrawing };

function visible(layer: Layer, scope: string | null, cutoff: number | null) {
  return layer.scope === scope && filterDrawingsForReplay([layer.item], cutoff).length > 0;
}

// Vela owns ordinary sketches and native undo. Only accepted reviews need a
// sidecar, keyed by the logical cell so it survives a renderer remount.
export class SecondaryDrawings {
  private readonly mounted = new Map<string, Layer>();
  private readonly parked = new Set<Layer>();

  private find(doc: SerializedDrawing) {
    const layer = this.mounted.get(doc.id);
    return layer?.doc.createdAt === doc.createdAt ? layer : undefined;
  }

  add(chart: Vela, scope: string, item: DrawingIR, cutoff: number | null) {
    if (item.meta.author !== 'agent' || !item.meta.tag?.startsWith('review:') || item.meta.private ||
        !filterDrawingsForReplay([item], cutoff).length) throw Error('当前图格无法绘制');
    const { type, paneId, anchors, style, text } = drawingIrToSerialized(item, item.id);
    const added = chart.drawings.add(type, { paneId, anchors, style, text });
    const doc = added && chart.drawings.all().find(d => d.id === added.id);
    if (!doc) throw Error('当前图格无法绘制');
    this.mounted.set(doc.id, { scope, item: structuredClone(item), doc });
    return doc.id;
  }

  // fromJSON discards undo history, so absent handles can no longer return.
  replaced(chart: Vela) {
    if (!this.mounted.size) return;
    const present = new Set(chart.drawings.all().filter(d => this.find(d)).map(d => d.id));
    for (const id of this.mounted.keys()) if (!present.has(id)) this.mounted.delete(id);
  }

  adopt(doc: SerializedDrawing) {
    const layer = this.find(doc);
    if (layer) layer.item.meta = { ...layer.item.meta, author: 'owner', tag: undefined };
  }

  read(doc: SerializedDrawing, scope: string | null, cutoff: number | null): DrawingIR[] {
    const layer = this.find(doc);
    if (layer && layer.scope !== scope) return [];
    try {
      const item = serializedToDrawingIr(doc, layer?.item, {
        author: 'owner', private: false, asOfMs: null, now: doc.createdAt,
      });
      if (layer) item.meta = { ...layer.item.meta };
      return filterDrawingsForReplay([{ ...item, id: doc.id }], cutoff);
    } catch (error) {
      // A native note can exceed the wire format's limits. Keep it local.
      if (error instanceof ZodError) return [];
      throw error;
    }
  }

  // Remove out-of-scope records from the native document entirely. Hiding
  // them would still put their text in the object tree and native history.
  project(chart: Vela, scope: string | null, cutoff: number | null) {
    if (!this.mounted.size && !this.parked.size) return;
    const doc = chart.drawings.toJSON();
    let changed = false;
    const drawings = doc.drawings.filter(d => {
      const layer = this.find(d);
      if (!layer) return true;
      layer.doc = d;
      layer.item.anchors = d.anchors.map(a => ({ timeMs: a.time, price: a.price }));
      if (visible(layer, scope, cutoff)) return true;
      this.mounted.delete(d.id);
      this.parked.add(layer);
      changed = true;
      return false;
    });
    for (const layer of this.parked) {
      if (!visible(layer, scope, cutoff)) continue;
      // Vela may have reused the old numeric ID for an unrelated drawing.
      const next = { ...layer.doc, id: 'janus-review:' + layer.item.id };
      layer.doc = next;
      this.mounted.set(next.id, layer);
      this.parked.delete(layer);
      drawings.push(next);
      changed = true;
    }
    if (changed) chart.drawings.fromJSON({ ...doc, drawings });
  }
}
