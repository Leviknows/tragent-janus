import { describe, expect, it, vi } from 'vitest';
import { drawingIrToSerialized, normalizeVelaTimeframe, toVelaTimeframe, type Vela, type VelaAdapter } from '@tragent-janus/adapter-vela';
import { TimeframeSchema, shiftBar, type DrawingIR, type Timeframe } from '@tragent-janus/protocol';
import { bindCellDrawings } from '../cellDrawings';
import { drawingKey } from '../market';
import { createDrawingStorage, openDrawingDocument } from '../drawingDocuments';
import { matchesTimeframe } from '../timeframeSearch';
import { selectedClose } from '../replayPicker';
import { captureStudies, replaceStudies } from '../studyTemplates';

const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;
const start = Date.UTC(2024, 1, 1);

describe('Vela timeframe selection', () => {
  it.each(TimeframeSchema.options)('round trips %s and replays exactly through the selected candle', tf => {
    expect(normalizeVelaTimeframe(toVelaTimeframe(tf))).toBe(tf);
    const closeMs = shiftBar(start, tf);
    const item = { openMs: start, closeMs: closeMs - 1, open: 1, high: 2, low: 1, close: 2, volume: 10, closed: true };
    expect(selectedClose([item], tf, start)).toBe(closeMs);
    expect(selectedClose([{ ...item, closed: false }], tf, start)).toBeNull();
    expect(selectedClose([item], tf, null)).toBeNull();
    expect(selectedClose([item], tf, closeMs)).toBeNull();
  });
  it('distinguishes minute, week and month and finds hourly intervals by total minutes', () => {
    const find = (input: string) => TimeframeSchema.options.filter(tf => matchesTimeframe(tf, input));
    expect(find('1m')).toEqual(['1m']);
    expect(find('1M')).toEqual(['1M']);
    expect(find('月')).toEqual(['1M']);
    expect(find('周')).toEqual(['1w']);
    expect(find('45 分钟')).toEqual(['45m']);
    expect(find('180')).toEqual(['3h']);
    expect(find('1D')).toEqual(['1d']);
    expect(find('hours?')).toEqual([]);
  });
});

function memory() {
  const entries = new Map<string, string>();
  return { getItem: (k: string) => entries.get(k) ?? null, setItem: (k: string, v: string) => entries.set(k, v) };
}
function line(id: string, extra: Partial<DrawingIR['meta']> = {}): DrawingIR {
  return {
    id, kind: 'horizontal_line', anchors: [{ timeMs: start, price: 10 }], visible: true, locked: false,
    style: { color: '#000', lineWidth: 1, lineStyle: 'solid' },
    meta: { author: 'owner', private: false, untrustedText: false, createdAtMs: 3, updatedAtMs: 3, ...extra },
  };
}

describe('market drawing documents', () => {
  it('merges legacy intervals without modifying the originals or widening scoped annotations', () => {
    const storage = memory();
    const open = (tf: Timeframe) => openDrawingDocument(storage, market, tf, false);
    const put = (timeframe: Timeframe, drawings: DrawingIR[]) => {
      const data = JSON.stringify({ schemaVersion: 1, market, timeframe, drawings });
      const key = drawingKey({ market, timeframe });
      storage.setItem(key, data);
      return () => expect(storage.getItem(key)).toBe(data);
    };
    const verify = put('1h', [line('one'), line('ai', { author: 'agent', tag: 'review:12' }),
      line('cutoff', { asOfMs: 12 }), { ...line('pane'), paneId: 'rsi' }]);
    put('15m', [line('two', { private: true })]);
    const day = open('1d');
    expect(day.items.map(d => d.id)).toEqual(['two', 'one']);
    expect(day.items[0]?.meta.private).toBe(true);
    expect(day.save([line('new')])).toBe(true);
    expect(open('1h').items.map(d => d.id)).toEqual(['new', 'ai', 'cutoff', 'pane']);
    expect(open('15m').items.map(d => d.id)).toEqual(['new']);
    verify();
  });
  it('refuses stale writes, isolates markets, data sources and secondary grid cells', () => {
    const storage = memory();
    const first = openDrawingDocument(storage, market, '1h', false);
    const stale = openDrawingDocument(storage, market, '5m', false);
    first.save([line('original')]);
    expect(stale.stale()).toBe(true);
    expect(stale.save([])).toBe(false);
    expect(openDrawingDocument(storage, market, '3m', false).items[0]?.id).toBe('original');
    expect(openDrawingDocument(storage, market, '1h', true).items).toEqual([]);
    expect(openDrawingDocument(storage, { ...market, marketType: 'perp' }, '1h', false).items).toEqual([]);
    const second = openDrawingDocument(storage, market, '1h', false, 'c2');
    expect(second.items).toEqual([]);
    second.save([line('second')]);
    expect(openDrawingDocument(storage, market, '3h', false, 'c2').items[0]?.id).toBe('second');
    expect(openDrawingDocument(storage, market, '3h', false, 'c3').items).toEqual([]);
    expect(first.stale()).toBe(false);
  });
  it('lets the adapter park reviews before swapping cell notebooks at load start', () => {
    const storage = memory();
    const notebook = openDrawingDocument(storage, market, '1h', false, 'c2');
    notebook.save([line('btc')]);
    const review = drawingIrToSerialized(line('accepted', { author: 'agent' }), 'review');
    let docs = [review];
    let clearBeforeLoad = false;
    let parked: typeof review | undefined;
    const current = { symbol: 'BINANCE:BTCUSDT', timeframe: '1h' };
    const events = new EventTarget();
    const chart = {
      market: current, data: { canonicalSymbol: (symbol: string) => symbol },
      drawings: {
        all: () => docs, setClearOnSymbolChange: (on: boolean) => { clearBeforeLoad = on; },
        fromJSON: (next: { drawings: typeof docs }) => { docs = next.drawings; },
      },
      on: (name: string, fn: () => void) => {
        events.addEventListener(name, fn);
        return () => events.removeEventListener(name, fn);
      },
    } as unknown as Vela;
    const adapter = {
      getCurrentSnapshot: () => ({}), getReplayState: () => ({ active: false }),
      isSecondaryOverlay: (_id: string, d: typeof review) => d.id === 'review',
    } as unknown as VelaAdapter;
    // Vela clears before load:start if enabled. The adapter runs first on
    // load:start and can only park reviews that are still mounted.
    function change(symbol: string) {
      if (clearBeforeLoad) docs = [];
      current.symbol = symbol;
      if (symbol === 'BINANCE:BTCUSDT') {
        if (parked) docs.push(parked);
      } else {
        parked = docs.find(d => d.id === 'review');
        docs = docs.filter(d => d !== parked);
      }
      events.dispatchEvent(new Event('load:start'));
    }
    vi.stubGlobal('window', new EventTarget());
    const cell = bindCellDrawings(adapter, 'c2', chart, storage, () => false, vi.fn());
    try {
      expect(docs.map(d => d.id)).toEqual(['btc', 'review']);
      change('BINANCE:ETHUSDT');
      expect(docs).toHaveLength(0);
      change('BINANCE:BTCUSDT');
      expect(docs.map(d => d.id)).toEqual(['btc', 'review']);
      expect(notebook.stale()).toBe(false);
    } finally { cell.dispose(); vi.unstubAllGlobals(); }
  });

  it('retains edits between intervals when the browser rejects a write', () => {
    const warn = vi.fn();
    const disk = memory();
    const storage = createDrawingStorage(() => ({ ...disk, setItem: () => { throw Error('quota'); } }), warn);
    const first = openDrawingDocument(storage, market, '15m', false);
    first.save([line('backup')]);
    const second = openDrawingDocument(storage, market, '1d', false);
    expect(second.items[0]?.id).toBe('backup');
    expect(warn).toHaveBeenCalledOnce();
    expect(disk.getItem(first.key)).toBeNull();
  });
  it('keeps invalid documents intact and rejects collisions with other timeframes', () => {
    const storage = memory();
    const first = openDrawingDocument(storage, market, '1h', false);
    first.save([line('agent', { author: 'agent' })]);
    const second = openDrawingDocument(storage, market, '4h', false);
    expect(() => second.save([line('agent')])).toThrow('Duplicate');
    storage.setItem(first.key, '{');
    expect(() => openDrawingDocument(storage, market, '1h', false)).toThrow();
    expect(storage.getItem(first.key)).toBe('{');
  });
});

describe('focused chart indicator templates', () => {
  const native = (nativeType?: string) => ({
    nativeType, remove: vi.fn(), setVisible: vi.fn(), visible: false, inputValues: () => ({ period: 8 }),
  });
  const template = { name: 'custom', indicators: [{ kind: 'vegas' as const }], natives: [{ type: 'cci', inputs: {}, visible: false }] };
  it('captures the focused cell without primary-only series and keeps independent handles', () => {
    const old = native('ema');
    const protectedHandles = [native('compare'), native(), native('janus.lines')];
    const add = native('cci');
    const chart = { indicators: () => [old, ...protectedHandles], addNativeIndicator: () => add } as unknown as Vela;
    const adapter = { getWorkspace: () => ({ chart }), getChart: () => ({ indicators: () => [] }) } as unknown as VelaAdapter;
    const captured = captureStudies(adapter, 'test', () => template.indicators, true);
    expect(captured.indicators).toEqual([]);
    expect(captured.natives).toEqual([{ type: 'ema', inputs: { period: 8 }, visible: false }]);
    expect(replaceStudies(chart, template, new Set(['cci']), false)).toBe(true);
    expect(add.setVisible).toHaveBeenCalledWith(false);
    expect(old.remove).toHaveBeenCalledOnce();
    for (const h of protectedHandles) expect(h.remove).not.toHaveBeenCalled();
  });
  it('retains the previous indicators for unsupported templates or a failed native addition', () => {
    const old = native('rsi');
    const added = native('cci');
    const add = vi.fn().mockReturnValueOnce(added).mockImplementationOnce(() => { throw Error('bad input'); });
    const chart = { indicators: () => [old], addNativeIndicator: add } as unknown as Vela;
    expect(() => replaceStudies(chart, template, new Set(), false)).toThrow();
    expect(() => replaceStudies(chart, { ...template, natives: [...template.natives, ...template.natives] }, new Set(['cci']), false)).toThrow('bad input');
    expect(old.remove).not.toHaveBeenCalled();
    expect(added.remove).toHaveBeenCalledOnce();
  });
});
