import type { Chart, DrawingState } from '@tradecanvas/chart';
import {
  DrawingIRSchema, filterDrawingsForReplay, JanusServiceError,
  type DrawingAuthor, type DrawingIR, type DrawingPatch,
} from '@tragent-janus/protocol';
import { DrawingSidecarStore, engineTypeToKind, kindToEngineType } from './drawingsStore.js';

function toState(item: DrawingIR, id: string): DrawingState {
  return {
    id, type: kindToEngineType(item.kind, item.engineType),
    anchors: item.anchors.map(a => ({ time: a.timeMs, price: a.price })),
    style: { ...item.style, text: item.text },
    visible: item.visible, locked: item.locked, paneId: item.paneId,
    options: item.options as DrawingState['options'],
  };
}

export class DrawingSync {
  readonly store = new DrawingSidecarStore();
  ownerPrivate = false;
  private writing = false;
  // A native undo of a deletion brings back the engine id, but no Janus metadata.
  private readonly removed = new Map<string, DrawingIR>();

  constructor(
    private readonly chart: Chart,
    private readonly cutoff: () => number | null,
    private readonly notify: (items: DrawingIR[]) => void,
  ) {
    chart.on('drawingCreate', e => this.sync(e.payload.id));
    chart.on('drawingUpdate', e => this.sync(e.payload.id));
    chart.on('drawingRemove', e => {
      if (this.writing) return;
      const id = this.store.engineToIrId.get(e.payload.id);
      if (id) this.forget(id, 'owner');
    });
  }

  private write<T>(action: () => T): T {
    this.writing = true;
    try { return action(); } finally { this.writing = false; }
  }

  private changed(): void {
    this.notify([...this.store.masterDrawings.values()]);
  }

  private visible(drawing: DrawingIR): boolean {
    return filterDrawingsForReplay([drawing], this.cutoff()).length > 0;
  }

  private sync(engineId: string): void {
    if (this.writing) return;
    const state = this.chart.getDrawings().find(d => d.id === engineId);
    if (!state) return;
    const id = this.store.engineToIrId.get(engineId);
    const prev = id ? this.store.get(id) : this.removed.get(engineId);
    const now = Date.now();
    const next = DrawingIRSchema.parse({
      id: prev?.id ?? crypto.randomUUID(),
      kind: prev?.kind ?? engineTypeToKind(state.type), engineType: state.type,
      anchors: state.anchors.map(a => ({ timeMs: a.time, price: a.price })),
      style: state.style, text: state.style.text, visible: state.visible, locked: state.locked,
      options: state.options, paneId: state.paneId,
      meta: prev ? { ...prev.meta, updatedAtMs: now } : {
        author: 'owner', private: this.ownerPrivate, untrustedText: false,
        createdAtMs: now, updatedAtMs: now, asOfMs: this.cutoff(),
      },
    });
    // A stale undo cannot replace a sketch that has since reused the public id.
    if (!id && this.store.get(next.id)) return this.project();
    this.removed.delete(engineId);
    this.store.masterDrawings.set(next.id, next);
    this.store.bind(next.id, engineId);
    if (!this.visible(next)) this.project();
    this.changed();
  }

  project(): void {
    const states = this.store.visibleForReplay(this.cutoff()).map(item => {
      let id = this.store.irToEngineId.get(item.id);
      if (!id) {
        id = crypto.randomUUID();
        this.store.bind(item.id, id);
      }
      return toState(item, id);
    });
    this.write(() => this.chart.setDrawings(states));
  }

  replace(drawings: readonly DrawingIR[]): void {
    this.store.replace(drawings);
    this.removed.clear();
    // A file/market switch is a new undo context. Ordinary edits and replay never reload layouts.
    const history = this.chart.getUndoRedoState();
    if (history.canUndo || history.canRedo) {
      const layout = this.chart.saveState();
      if (layout) this.write(() => this.chart.loadState(layout));
    }
    this.project();
    this.changed();
  }

  add(item: DrawingIR, caller: DrawingAuthor): string {
    const id = this.store.add(item, caller);
    if (this.visible(item)) {
      const { id: _, ...state } = toState(item, id);
      const engineId = this.write(() => this.chart.addDrawing(state));
      if (!engineId) {
        this.store.remove(id, 'owner');
        throw new JanusServiceError('INVALID_PARAMS', 'Cannot draw on this pane', 400);
      }
      this.store.bind(id, engineId);
    }
    this.changed();
    return id;
  }

  update(id: string, patch: DrawingPatch, caller: DrawingAuthor): boolean {
    const prev = this.store.get(id);
    if (!prev) return false;
    if (caller !== 'owner' && !prev.meta.private) {
      if (!this.visible(prev)) return false;
      if (patch.anchors && !this.visible({ ...prev, anchors: patch.anchors })) {
        throw new JanusServiceError('INVALID_PARAMS', 'Anchor outside replay', 400);
      }
    }
    if (!this.store.update(id, patch, caller)) return false;
    const next = this.store.get(id)!;
    const engineId = this.store.irToEngineId.get(id);
    if (this.visible(prev) !== this.visible(next) || prev.anchors.length !== next.anchors.length) {
      this.project();
    } else if (engineId && this.visible(next)) {
      const state = toState(next, engineId);
      this.write(() => {
        if (patch.anchors || patch.style || patch.text !== undefined || patch.options) {
          this.chart.updateDrawing(engineId, {
            anchors: patch.anchors && state.anchors,
            style: state.style, options: state.options,
          });
        }
        if (patch.visible !== undefined) this.chart.setDrawingVisible(engineId, next.visible);
        if (patch.locked !== undefined) this.chart.setDrawingLocked(engineId, next.locked);
      });
    }
    this.changed();
    return true;
  }

  private forget(id: string, caller: DrawingAuthor): boolean {
    const prev = this.store.get(id);
    const engineId = this.store.irToEngineId.get(id);
    if (prev && caller !== 'owner' && !prev.meta.private && !this.visible(prev)) return false;
    if (!prev || !this.store.remove(id, caller)) return false;
    if (engineId) this.removed.set(engineId, prev);
    this.changed();
    return true;
  }

  remove(id: string, caller: DrawingAuthor): boolean {
    const engineId = this.store.irToEngineId.get(id);
    if (!this.forget(id, caller)) return false;
    if (engineId) this.write(() => this.chart.removeDrawing(engineId));
    return true;
  }

  publicStates(all = this.chart.getDrawings()): DrawingState[] {
    return all.filter(d => {
      const id = this.store.engineToIrId.get(d.id);
      const item = id && this.store.get(id);
      return item && !item.meta.private && this.visible(item);
    });
  }

  // The capture is synchronous. Restore before yielding, even if the renderer fails.
  publicCapture<T>(capture: () => T): T {
    const all = this.chart.getDrawings();
    const visible = this.publicStates(all);
    if (visible.length === all.length) return capture();
    return this.write(() => {
      try {
        this.chart.setDrawings(visible);
        return capture();
      } finally {
        this.chart.setDrawings(all);
      }
    });
  }
}
