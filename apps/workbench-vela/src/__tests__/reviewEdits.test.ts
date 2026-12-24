import { describe, expect, it, vi } from 'vitest';
import { DrawingSidecarStore, type VelaAdapter } from '@tragent-janus/adapter-vela';
import type { ChartQuestion, DrawingIR, DrawingPatch } from '@tragent-janus/protocol';
import { prepareEdit } from '../reviewEdits';

const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;
const move = { id: 'owner', action: 'update', text: '<b>new</b>', anchors: [{ timeMs: 100, price: 123 }] } as const;
const change = { ...move, anchors: [...move.anchors] };
const remove = { id: 'owner', action: 'remove' } as const;
function setup() {
  const original: DrawingIR = {
    id: 'owner', kind: 'horizontal_line', anchors: [{ timeMs: 10, price: 100 }], visible: true, locked: false,
    style: { color: 'red', lineWidth: 1, lineStyle: 'solid' }, text: 'before',
    meta: { author: 'owner', private: false, untrustedText: false, createdAtMs: 1, updatedAtMs: 1 },
    options: { note: { frozen: true } },
  };
  const store = new DrawingSidecarStore();
  store.add(original);
  const chart = { market: { symbol: market.symbol, timeframe: '1h' }, data: { canonicalSymbol: () => market.symbol } };
  const ws = { active: { id: 'a', chart } };
  const clock = { asOfMs: 100 };
  const meta = { market: { ...market }, timeframe: '1h', asOfMs: null };
  const writes = {
    addDrawing: vi.fn((item: DrawingIR) => store.add(item)),
    removeDrawing: vi.fn((id: string) => store.remove(id, 'owner')),
    updateDrawing: vi.fn((id: string, patch: DrawingPatch) => store.update(id, patch, 'owner')),
  };
  const adapter = {
    getWorkspace: () => ws,
    getChart: () => chart,
    getGridLayout: () => 'single',
    getCurrentSnapshot: () => ({ meta }),
    getReplayState: () => clock,
    getDrawings: () => store.visibleForReplay(clock.asOfMs),
    ...writes,
  } as unknown as VelaAdapter;
  const question: ChartQuestion = {
    market, timeframe: '1h', asOfMs: 100, snapshotVersion: 'f'.repeat(64),
    questionId: crypto.randomUUID(), visibleFromMs: 0, visibleToMs: 100, recentBars: [], prompt: 'review',
    reference: original, target: 'single/a/BINANCE:BTCUSDT/1h/100', expiresAt: Date.now() + 60_000,
  };
  return { adapter, question, original, store, ws, clock, meta, writes };
}

describe('owner-reviewed chart edits', () => {
  it('hides later edits to old anchors from earlier chart and MCP reads, then restores the original cutoff', () => {
    for (const patch of [{ text: 'Confirmed at 100' }, { anchors: [{ timeMs: 20, price: 99 }] }]) {
      const { adapter, question, clock, store, original } = setup();
      original.meta.asOfMs = 15;
      store.replace([original]);
      const restore = prepareEdit(adapter, question, { id: 'owner', action: 'update', ...patch }).apply();
      expect(store.visibleForAgent(100)[0]).toMatchObject(patch);
      clock.asOfMs = 50;
      expect(adapter.getDrawings()).toHaveLength(0);
      expect(store.visibleForAgent(50)).toHaveLength(0);
      clock.asOfMs = 100;
      restore();
      expect(store.visibleForAgent(50)[0]).toMatchObject({ text: 'before', meta: { asOfMs: 15 } });
    }
  });

  it('stamps a live edit even when the original drawing had no cutoff', () => {
    const { adapter, question, clock, store } = setup();
    Object.assign(clock, { asOfMs: null });
    question.asOfMs = null;
    question.target = 'single/a/BINANCE:BTCUSDT/1h/live';
    const before = Date.now() - 1;
    const restore = prepareEdit(adapter, question, { id: 'owner', action: 'update', text: 'Live' }).apply();
    expect(store.visibleForAgent(before)).toHaveLength(0);
    restore();
    expect(store.visibleForAgent(before)[0]!.meta.asOfMs).toBeUndefined();
  });

  it('previews safe text and numbers without writing, applies once, preserves permissions and restores only the chosen item', () => {
    const { adapter, question, original, store, writes } = setup();
    const raw = structuredClone(change);
    const plan = prepareEdit(adapter, question, raw);
    expect(plan.lines.join(' ')).toContain('<b>new</b>');
    expect(writes.updateDrawing).not.toHaveBeenCalled();
    raw.anchors.push({ timeMs: 100, price: 123 });
    const restore = plan.apply();
    expect(store.get('owner')).toMatchObject({
      text: change.text, anchors: change.anchors, meta: { author: 'owner', private: false, untrustedText: true },
    });
    expect(writes.updateDrawing.mock.calls[0]![1]).toEqual({
      anchors: change.anchors, text: change.text, meta: { untrustedText: true, asOfMs: 100 },
    });
    expect(() => plan.apply()).toThrow();
    store.add({ ...original, id: 'other' });
    restore();
    expect(store.get('owner')).toMatchObject({ text: original.text, anchors: original.anchors, meta: { untrustedText: false } });
    expect(store.get('other')).toBeDefined();
    expect(restore).toThrow();
  });

  it('clears the label when restoring an initially unlabelled line and never rewrites its anchors', () => {
    const { adapter, question, original, store, writes } = setup();
    delete original.text;
    store.replace([original]);
    const restore = prepareEdit(adapter, question, { id: original.id, action: 'update', text: 'AI' }).apply();
    restore();
    expect(store.get('owner')!.text).toBe('');
    expect(store.get('owner')!.meta.untrustedText).toBe(false);
    expect(writes.updateDrawing.mock.calls.every(([, patch]) => !('anchors' in patch))).toBe(true);
  });

  it('removes only an explicit reference, then restores the same IR and identifier without replacing other drawings', () => {
    const { adapter, question, store, original } = setup();
    question.references = [original];
    question.reference = undefined;
    const restore = prepareEdit(adapter, question, remove).apply();
    expect(store.get('owner')).toBeUndefined();
    restore();
    expect(store.get('owner')).toEqual(original);
  });

  it('refuses malformed, unreferenced, ambiguous, future, out-of-shape or privileged requests', () => {
    const { adapter, question, original, writes } = setup();
    for (const edit of [
      { ...remove, id: 'missing' }, { ...remove, text: 'bad' }, { ...change, meta: { author: 'agent', private: true } },
      { ...change, anchors: [{ timeMs: 101, price: 3 }] }, { ...change, anchors: [...change.anchors, ...change.anchors] },
    ]) expect(() => prepareEdit(adapter, question, edit)).toThrow();
    question.references = [{ ...original, locked: true }];
    expect(() => prepareEdit(adapter, question, remove)).toThrow();
    expect(writes.removeDrawing).not.toHaveBeenCalled();
    expect(writes.updateDrawing).not.toHaveBeenCalled();
  });

  it('does not disclose private, locked, invisible, secondary or AI-owned references in a preview', () => {
    for (const patch of [
      { locked: true }, { visible: false }, { paneId: 'indicator' }, { meta: { author: 'agent' as const } },
      { meta: { private: true } }, { meta: { asOfMs: 101 } },
    ]) {
      const { adapter, question, store } = setup();
      if ('paneId' in patch) store.get('owner')!.paneId = patch.paneId;
      else store.update('owner', patch, 'owner');
      question.reference = store.get('owner')!;
      expect(() => prepareEdit(adapter, question, remove)).toThrow();
    }
  });

  it('revalidates expiry, chart instance, identity, market, replay, and the entire drawing immediately before execution', () => {
    const scenarios: ((state: ReturnType<typeof setup>) => void)[] = [
      ({ ws }) => { ws.active.id = 'b'; },
      ({ ws }) => { ws.active.chart = { ...ws.active.chart }; },
      ({ clock }) => { clock.asOfMs--; },
      ({ meta }) => { meta.timeframe = '4h'; },
      ({ meta }) => { Object.assign(meta.market, { symbol: 'ETHUSDT' }); },
      ({ store }) => { store.get('owner')!.meta.private = true; },
      ({ store }) => { store.get('owner')!.locked = true; },
      ({ store }) => { store.get('owner')!.meta.author = 'agent'; },
      ({ store }) => { store.get('owner')!.options!.note = { frozen: false }; },
      ({ store }) => { store.get('owner')!.style.lineWidth = 2; },
      ({ store }) => { store.get('owner')!.meta.updatedAtMs++; },
      ({ store }) => { store.remove('owner', 'owner'); },
    ];
    for (const mutate of scenarios) {
      const state = setup();
      const plan = prepareEdit(state.adapter, state.question, remove);
      mutate(state);
      expect(() => plan.apply()).toThrow();
      expect(state.writes.removeDrawing).not.toHaveBeenCalled();
    }
    const { adapter, question } = setup();
    const plan = prepareEdit(adapter, question, remove);
    vi.useFakeTimers().setSystemTime(question.expiresAt!);
    try {
      expect(() => plan.apply()).toThrow(/过期/);
      expect(() => prepareEdit(adapter, question, remove)).toThrow(/过期/);
    } finally { vi.useRealTimers(); }
  });

  it('never overwrites newer work, a reused ID, a different target, or a hidden replay entry during undo', () => {
    const state = setup();
    const restore = prepareEdit(state.adapter, state.question, change).apply();
    state.store.get('owner')!.meta.updatedAtMs++;
    expect(restore).toThrow();
    expect(state.writes.updateDrawing).toHaveBeenCalledTimes(1);
    for (const hidden of [false, true]) {
      const { adapter, question, store, original, clock } = setup();
      const undo = prepareEdit(adapter, question, remove).apply();
      clock.asOfMs--;
      expect(undo).toThrow();
      clock.asOfMs++;
      const later = { ...original, text: 'newer', anchors: [{ timeMs: hidden ? 101 : 1, price: 1 }] };
      store.add(later);
      expect(undo).toThrow();
      expect(store.get('owner')).toEqual(later);
    }
  });
});
