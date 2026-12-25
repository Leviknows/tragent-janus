import type { SerializedDrawing } from '@luxalgo/vela';
import {
  DrawingIRSchema, DrawingPatchSchema, DrawingStoreFileSchema,
  filterDrawingsForAgent, filterDrawingsForReplay, JanusServiceError,
  type DrawingAuthor, type DrawingIR, type DrawingKind, type DrawingPatch,
  type DrawingStoreFile, type MarketRef, type Timeframe,
} from '@tragent-janus/protocol';

// Pane coordinates, replay annotations and agent layers depend on their series.
export function isCrossTimeframeDrawing(item: DrawingIR) {
  return item.meta.author === 'owner' && item.meta.asOfMs == null && !item.meta.tag?.startsWith('review:')
    && (!item.paneId || item.paneId === 'price');
}

const velaTypes = {
  trend_line: 'trendline',
  horizontal_line: 'hline',
  horizontal_ray: 'hray',
  vertical_line: 'vline',
  ray: 'ray',
  extended_line: 'extendedline',
  parallel_channel: 'parallelchannel',
  rectangle: 'box',
  fib_retracement: 'fibretracement',
  fib_extension: 'fibextension',
  text: 'text',
  callout: 'callout',
  price_range: 'infoline',
  date_range: 'datepricerange',
  risk_reward: 'position',
} satisfies Record<Exclude<DrawingKind, 'custom'>, string>;

const kinds = new Map(Object.entries(velaTypes).map(([kind, type]) => [type, kind as DrawingKind]));

export function kindToVelaType(kind: DrawingKind, engineType?: string): string {
  return kind === 'custom' ? engineType ?? 'trendline' : velaTypes[kind];
}

export function velaTypeToKind(type: string): DrawingKind {
  return kinds.get(type) ?? 'custom';
}

export function drawingIrToSerialized(item: DrawingIR, engineId: string, zIndex?: number): SerializedDrawing {
  const { color, lineWidth, lineStyle, fillColor, fillOpacity, textColor } = item.style;
  return {
    id: engineId,
    type: kindToVelaType(item.kind, item.engineType),
    paneId: item.paneId ?? 'price',
    anchors: item.anchors.map(a => ({ time: a.timeMs, price: a.price })),
    style: { lineColor: color, lineWidth, lineStyle, fillColor, fillOpacity },
    text: item.text === undefined ? undefined : {
      value: item.text, color: textColor, size: 'normal', hAlign: 'left', vAlign: 'top',
    },
    visible: item.visible,
    locked: item.locked,
    zIndex: zIndex ?? 0,
    createdAt: item.meta.createdAtMs,
    props: item.options,
  };
}

function validColor(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function serializedToDrawingIr(
  doc: SerializedDrawing,
  prev?: DrawingIR,
  defaults?: { author: DrawingAuthor; private: boolean; asOfMs: number | null; now?: number },
): DrawingIR {
  const now = defaults?.now ?? Date.now();
  const author = defaults?.author ?? 'owner';
  const { lineColor, lineWidth, lineStyle, fillColor, fillOpacity } = doc.style;
  return DrawingIRSchema.parse({
    id: prev?.id ?? crypto.randomUUID(),
    kind: prev?.kind ?? velaTypeToKind(doc.type),
    engineType: doc.type,
    paneId: doc.paneId,
    anchors: doc.anchors.map(a => ({ timeMs: a.time, price: a.price })),
    style: {
      color: validColor(lineColor) ?? prev?.style.color ?? '#3b82f6',
      lineWidth: Number.isFinite(lineWidth) && lineWidth > 0 ? Math.min(lineWidth, 20) : 2,
      lineStyle: lineStyle === 'dashed' || lineStyle === 'dotted' ? lineStyle : 'solid',
      fillColor: validColor(fillColor),
      fillOpacity: fillOpacity !== undefined && Number.isFinite(fillOpacity)
        ? Math.max(0, Math.min(1, fillOpacity)) : undefined,
      textColor: doc.text ? validColor(doc.text.color) : prev?.style.textColor,
      fontSize: prev?.style.fontSize,
    },
    text: doc.text?.value,
    visible: doc.visible,
    locked: doc.locked,
    options: doc.props,
    meta: prev ? { ...prev.meta, updatedAtMs: now } : {
      author, private: defaults?.private ?? false, untrustedText: author !== 'owner',
      createdAtMs: Number.isSafeInteger(doc.createdAt) && doc.createdAt >= 0 ? doc.createdAt : now,
      updatedAtMs: now, asOfMs: defaults?.asOfMs ?? null,
    },
  });
}

function privateDrawing(): never {
  throw new JanusServiceError('PRIVACY_VIOLATION', 'Owner privileges required', 403);
}

function duplicateId(): never {
  throw new JanusServiceError('INVALID_PARAMS', 'Duplicate drawing id', 400);
}

/** IR is authoritative even when a replay temporarily removes drawings from the engine. */
export class DrawingSidecarStore {
  readonly masterDrawings = new Map<string, DrawingIR>();
  readonly irToEngineId = new Map<string, string>();
  readonly engineToIrId = new Map<string, string>();

  get(id: string): DrawingIR | undefined {
    return this.masterDrawings.get(id);
  }

  bind(id: string, engineId: string): void {
    const current = this.engineToIrId.get(engineId);
    if (current && current !== id) duplicateId();
    const previous = this.irToEngineId.get(id);
    if (previous) this.engineToIrId.delete(previous);
    this.irToEngineId.set(id, engineId);
    this.engineToIrId.set(engineId, id);
  }

  replace(drawings: readonly DrawingIR[]): void {
    const next = DrawingIRSchema.array().parse(drawings);
    if (new Set(next.map(d => d.id)).size !== next.length) duplicateId();
    this.masterDrawings.clear();
    this.irToEngineId.clear();
    this.engineToIrId.clear();
    for (const drawing of next) this.masterDrawings.set(drawing.id, drawing);
  }

  add(drawing: DrawingIR, caller: DrawingAuthor = 'owner'): string {
    const item = DrawingIRSchema.parse(drawing);
    if (caller !== 'owner') {
      if (this.get(item.id)?.meta.private || item.meta.private || item.meta.author === 'owner') {
        privateDrawing();
      }
      item.meta.untrustedText = true;
    }
    if (this.get(item.id)) duplicateId();
    this.masterDrawings.set(item.id, item);
    return item.id;
  }

  update(id: string, patch: DrawingPatch, caller: DrawingAuthor): boolean {
    const existing = this.get(id);
    if (!existing) return false;
    if (caller !== 'owner' && (existing.meta.author === 'owner' || existing.locked || existing.meta.tag?.startsWith('review:') ||
        existing.meta.private || patch.meta?.private || patch.meta?.author === 'owner')) {
      privateDrawing();
    }
    const change = DrawingPatchSchema.parse(patch);
    const meta = { ...existing.meta, updatedAtMs: Date.now(), ...change.meta };
    if (caller !== 'owner') {
      meta.untrustedText = true;
      meta.createdAtMs = existing.meta.createdAtMs;
      meta.asOfMs = existing.meta.asOfMs;
    }
    const item = DrawingIRSchema.parse({
      ...existing,
      ...change,
      style: { ...existing.style, ...change.style },
      options: change.options ? { ...existing.options, ...change.options } : existing.options,
      meta,
    });
    this.masterDrawings.set(id, item);
    return true;
  }

  remove(id: string, caller: DrawingAuthor): boolean {
    const item = this.get(id);
    if (caller !== 'owner' && item && (item.meta.private || item.meta.author === 'owner' ||
        item.locked || item.meta.tag?.startsWith('review:'))) privateDrawing();
    const engineId = this.irToEngineId.get(id);
    if (engineId) this.engineToIrId.delete(engineId);
    this.irToEngineId.delete(id);
    return this.masterDrawings.delete(id);
  }

  visibleForReplay(asOfMs: number | null): DrawingIR[] {
    return filterDrawingsForReplay([...this.masterDrawings.values()], asOfMs);
  }

  visibleForAgent(asOfMs: number | null): DrawingIR[] {
    return filterDrawingsForAgent(this.visibleForReplay(asOfMs));
  }

  serialize(market: MarketRef, timeframe: Timeframe): string {
    return JSON.stringify(DrawingStoreFileSchema.parse({
      schemaVersion: 1, market, timeframe, drawings: [...this.masterDrawings.values()],
    }), null, 2);
  }

  deserialize(json: string): DrawingStoreFile {
    const file = DrawingStoreFileSchema.parse(JSON.parse(json));
    this.replace(file.drawings);
    return file;
  }
}
