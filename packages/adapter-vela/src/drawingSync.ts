import type { SerializedDrawing, Vela } from '@luxalgo/vela';
import {
  filterDrawingsForReplay, JanusServiceError,
  type DrawingAuthor, type DrawingIR, type DrawingPatch,
} from '@tragent-janus/protocol';
import { drawingIrToSerialized, DrawingSidecarStore, serializedToDrawingIr } from './drawingsStore.js';

export class VelaDrawingSync {
  readonly store = new DrawingSidecarStore();
  ownerPrivate = false;
  private writing = false;
  private readonly unsubscribe: (() => void)[];
  // Undo restores Vela's document without the Janus identity or privacy metadata.
  private readonly removed = new Map<string, DrawingIR>();
  // Compare Vela's own snapshots, since tools can supply defaults or omit IR options.
  private readonly snapshots = new Map<string, string>();

  constructor(
    private readonly chart: Vela,
    private readonly cutoff: () => number | null,
    private readonly notify: (items: DrawingIR[]) => void,
  ) {
    this.unsubscribe = [
      chart.on('drawing:created', ({ id }) => this.sync(id)),
      chart.on('drawing:edited', ({ id }) => this.sync(id)),
      chart.on('drawing:removed', ({ id }) => {
        if (this.writing) return;
        const irId = this.store.engineToIrId.get(id);
        if (irId && this.forget(irId, 'owner')) this.changed();
      }),
      chart.on('drawing:history', () => this.reconcile()),
      chart.on('drawing:replaced', () => this.reconcile()),
    ];
  }

  dispose(): void {
    for (const off of this.unsubscribe.splice(0)) off();
  }

  private write<T>(action: () => T): T {
    const previous = this.writing;
    this.writing = true;
    try { return action(); } finally { this.writing = previous; }
  }

  private changed(): void {
    this.notify([...this.store.masterDrawings.values()]);
  }

  private visible(item: DrawingIR): boolean {
    return filterDrawingsForReplay([item], this.cutoff()).length > 0;
  }

  private remember(engineId?: string): void {
    if (engineId === undefined) this.snapshots.clear();
    for (const doc of this.chart.drawings.all()) {
      if (engineId === undefined || doc.id === engineId) this.snapshots.set(doc.id, JSON.stringify(doc));
    }
  }

  private sync(engineId: string): void {
    if (this.writing) return;
    const doc = this.chart.drawings.all().find(d => d.id === engineId);
    if (!doc) return;
    if (!this.accept(doc, false)) this.project();
    this.changed();
  }

  // A history step or a whole-document load emits no per-drawing events.
  private reconcile(): void {
    if (this.writing) return;
    const docs = this.chart.drawings.all();
    const present = new Set(docs.map(d => d.id));
    for (const [engineId, id] of this.store.engineToIrId) {
      if (!present.has(engineId)) this.forget(id, 'owner');
    }
    let needsProjection = false;
    for (const doc of docs) {
      if (!this.accept(doc, true)) needsProjection = true;
    }
    if (needsProjection) this.project();
    this.changed();
  }

  /** Return whether this document may stay on the chart after the whole step. */
  private accept(doc: SerializedDrawing, restoring: boolean): boolean {
    const id = this.store.engineToIrId.get(doc.id);
    const prev = id ? this.store.get(id) : restoring ? this.removed.get(doc.id) : undefined;
    // A stale undo must not overwrite a drawing that has since reused the IR id.
    if (!id && prev && this.store.get(prev.id)) return false;
    const snapshot = JSON.stringify(doc);
    if (id && prev && this.snapshots.get(doc.id) === snapshot) return this.visible(prev);
    const next = serializedToDrawingIr(doc, prev, {
      author: 'owner', private: this.ownerPrivate, asOfMs: this.cutoff(),
    });
    this.removed.delete(doc.id);
    this.snapshots.set(doc.id, snapshot);
    this.store.masterDrawings.set(next.id, next);
    this.store.bind(next.id, doc.id);
    return this.visible(next);
  }

  project(): void {
    // Vela can reuse a hidden drawing's numeric id after fromJSON resets its counter.
    const previous = new Map(this.store.irToEngineId);
    this.store.irToEngineId.clear();
    this.store.engineToIrId.clear();
    const states = this.store.visibleForReplay(this.cutoff()).map((item, zIndex) => {
      const engineId = previous.get(item.id) ?? crypto.randomUUID();
      this.store.bind(item.id, engineId);
      return drawingIrToSerialized(item, engineId, zIndex);
    });
    this.write(() => this.chart.drawings.fromJSON({ version: 1, drawings: states }));
    this.remember();
  }

  replace(drawings: readonly DrawingIR[]): void {
    this.store.replace(drawings);
    this.removed.clear();
    this.project();
    this.changed();
  }

  add(item: DrawingIR, caller: DrawingAuthor): string {
    const id = this.store.add(item, caller);
    if (this.visible(item)) {
      const { type, paneId, anchors, style, text, locked, visible, props } = drawingIrToSerialized(item, id);
      const init = { paneId, anchors, style, text, locked, visible, props };
      const drawing = this.write(() => {
        const added = this.chart.drawings.add(type, init);
        // Vela 0.11 ignores the initial visibility and lock flags.
        if (added && ((!visible && added.visible) || (locked && !added.locked))) {
          this.chart.drawings.update(added.id, { visible, locked });
        }
        return added;
      });
      if (!drawing) {
        this.store.remove(id, 'owner');
        throw new JanusServiceError('INVALID_PARAMS', 'Cannot draw on this pane', 400);
      }
      this.removed.delete(drawing.id);
      this.store.bind(id, drawing.id);
      this.remember(drawing.id);
    }
    this.changed();
    return id;
  }

  update(id: string, patch: DrawingPatch, caller: DrawingAuthor): boolean {
    const prev = this.store.get(id);
    if (!prev) return false;
    const wasVisible = this.visible(prev);
    if (caller !== 'owner' && !prev.meta.private && !patch.meta?.private && patch.meta?.author !== 'owner') {
      if (!wasVisible) return false;
      if (patch.anchors && !this.visible({ ...prev, anchors: patch.anchors })) {
        throw new JanusServiceError('INVALID_PARAMS', 'Anchor outside replay', 400);
      }
    }
    if (!this.store.update(id, patch, caller)) return false;
    const next = this.store.get(id)!;
    const engineId = this.store.irToEngineId.get(id);
    if (wasVisible !== this.visible(next) || prev.anchors.length !== next.anchors.length) {
      this.project();
    } else if (engineId && wasVisible && Object.keys(patch).some(key => key !== 'meta')) {
      const state = drawingIrToSerialized(next, engineId);
      const edit: Partial<SerializedDrawing> = {};
      if (patch.anchors) edit.anchors = state.anchors;
      if (patch.style) edit.style = state.style;
      if (patch.text !== undefined || patch.style?.textColor !== undefined) edit.text = state.text;
      if (patch.options) edit.props = state.props;
      this.write(() => {
        if (Object.keys(edit).length) this.chart.drawings.update(engineId, edit);
        if (patch.visible !== undefined) this.chart.drawings.show(engineId, next.visible);
        if (patch.locked !== undefined) this.chart.drawings.lock(engineId, next.locked);
      });
      this.remember(engineId);
    }
    this.changed();
    return true;
  }

  private forget(id: string, caller: DrawingAuthor): boolean {
    const prev = this.store.get(id);
    if (!prev || (caller !== 'owner' && !prev.meta.private && !this.visible(prev))) return false;
    const engineId = this.store.irToEngineId.get(id);
    if (!this.store.remove(id, caller)) return false;
    if (engineId) {
      this.removed.set(engineId, prev);
      this.snapshots.delete(engineId);
    }
    return true;
  }

  remove(id: string, caller: DrawingAuthor): boolean {
    const engineId = this.store.irToEngineId.get(id);
    if (!this.forget(id, caller)) return false;
    if (engineId) this.write(() => this.chart.drawings.remove(engineId));
    this.changed();
    return true;
  }

  private isPublic(doc: SerializedDrawing): boolean {
    const id = this.store.engineToIrId.get(doc.id);
    const item = id && this.store.get(id);
    return !!item && !item.meta.private && this.visible(item);
  }

  publicSerializedDrawings(all: readonly SerializedDrawing[] = this.chart.drawings.all()): SerializedDrawing[] {
    return all.filter(doc => this.isPublic(doc));
  }

  // The renderer override must cover only the synchronous capture, even on failure.
  publicCapture<T>(capture: () => T): T {
    const all = this.chart.drawings.all();
    const privateDocs = all.filter(doc => !this.isPublic(doc));
    if (!privateDocs.length) return capture();
    return this.write(() => {
      try {
        this.chart.drawings.setExternalDrag(privateDocs.map(d => ({ ...d, visible: false })));
        return capture();
      } finally {
        this.chart.drawings.setExternalDrag(null);
      }
    });
  }
}
