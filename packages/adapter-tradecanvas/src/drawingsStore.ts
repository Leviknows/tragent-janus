import {
  DrawingIRSchema, DrawingPatchSchema, DrawingStoreFileSchema,
  filterDrawingsForAgent, filterDrawingsForReplay, JanusServiceError,
  type DrawingAuthor, type DrawingIR, type DrawingKind, type DrawingPatch,
  type DrawingStoreFile, type MarketRef, type Timeframe,
} from '@tragent-janus/protocol';

const engineTypes = {
  trend_line: 'trendLine',
  horizontal_line: 'horizontalLine',
  horizontal_ray: 'horizontalRay',
  vertical_line: 'verticalLine',
  ray: 'ray',
  extended_line: 'extendedLine',
  parallel_channel: 'parallelChannel',
  rectangle: 'rectangle',
  fib_retracement: 'fibRetracement',
  fib_extension: 'fibExtension',
  text: 'text',
  callout: 'callout',
  price_range: 'priceRange',
  date_range: 'dateRange',
  risk_reward: 'riskReward',
} satisfies Record<Exclude<DrawingKind, 'custom'>, string>;

const kinds = new Map(Object.entries(engineTypes).map(([kind, type]) => [type, kind as DrawingKind]));

export function kindToEngineType(kind: DrawingKind, engineType?: string): string {
  return kind === 'custom' ? engineType ?? 'trendLine' : engineTypes[kind];
}

export function engineTypeToKind(type: string): DrawingKind {
  return kinds.get(type) ?? 'custom';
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
    if (caller !== 'owner' && (existing.meta.private || patch.meta?.private || patch.meta?.author === 'owner')) {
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
    if (caller !== 'owner' && this.get(id)?.meta.private) privateDrawing();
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
