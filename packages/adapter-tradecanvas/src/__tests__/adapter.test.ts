import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { Chart, type DrawingState, type ViewportState } from '@tradecanvas/chart';
import {
  DrawingKindSchema, DrawingStoreFileSchema, JanusServiceError,
  type BarSnapshot, type DrawingIR, type IndicatorSeries, type LiveBarEvent,
} from '@tragent-janus/protocol';
import {
  canApplyLiveBar, CanonicalIndicator, checkCanonicalSeries, createPriceLinesOverlay, DrawingSidecarStore,
  engineTypeToKind, kindToEngineType, NO_TRADING_FEATURES, priceToY, STRUCTURE_OVERLAY_IDS,
} from '../index.js';
import { DrawingSync } from '../drawingSync.js';
import { CanonicalIndicators } from '../canonicalIndicators.js';

const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;
const version = 'a'.repeat(64);

function sketch(id = 'owner', privateFlag = false): DrawingIR {
  return {
    id, kind: 'horizontal_line', anchors: [{ timeMs: 50, price: 100 }],
    style: { color: 'blue', lineWidth: 2, lineStyle: 'dotted' }, visible: true, locked: false,
    meta: { author: 'owner', private: privateFlag, untrustedText: false, createdAtMs: 10, updatedAtMs: 10 },
  };
}

describe('DrawingSidecarStore', () => {
  const types = ['trendLine', 'horizontalLine', 'horizontalRay', 'verticalLine', 'ray', 'extendedLine',
    'parallelChannel', 'rectangle', 'fibRetracement', 'fibExtension', 'text', 'callout', 'priceRange',
    'dateRange', 'riskReward', 'pitchfork'];
  it.each(DrawingKindSchema.options)('maps %s both ways', kind => {
    const engine = types[DrawingKindSchema.options.indexOf(kind)]!;
    expect(kindToEngineType(kind, engine)).toBe(engine);
    expect(engineTypeToKind(engine)).toBe(kind);
  });

  it('keeps nonstandard tool types and has a safe custom fallback', () => {
    expect(kindToEngineType('custom')).toBe('trendLine');
    for (const type of ['anchoredVWAP', 'barsPattern', 'brush', 'elliottTriangle', 'futureTool']) {
      expect(kindToEngineType(engineTypeToKind(type), type)).toBe(type);
    }
  });

  it('merges patches, maintains id bindings and removes both directions', () => {
    const store = new DrawingSidecarStore();
    const id = store.add(sketch());
    store.bind(id, 'one');
    store.bind(id, 'two');
    expect(store.engineToIrId.has('one')).toBe(false);
    expect(store.engineToIrId.get('two')).toBe(id);
    expect(store.update(id, { style: { color: 'red' }, meta: { tag: 'note', private: true } }, 'owner')).toBe(true);
    expect(store.get(id)).toMatchObject({
      style: { color: 'red', lineStyle: 'dotted' }, meta: { author: 'owner', tag: 'note', private: true },
    });
    expect(store.remove(id, 'owner')).toBe(true);
    expect(store.get(id)).toBeUndefined();
    expect(store.irToEngineId.size + store.engineToIrId.size).toBe(0);
    expect(store.update(id, {}, 'owner')).toBe(false);
    expect(store.remove(id, 'owner')).toBe(false);
  });

  it.each(['agent', 'mcp'] as const)('denies private writes and spoofing by %s', caller => {
    const store = new DrawingSidecarStore();
    store.add(sketch('secret', true));
    store.add(sketch('public'));
    for (const act of [
      () => store.update('secret', { meta: { private: false } }, caller),
      () => store.remove('secret', caller),
      () => store.add(sketch('secret'), caller),
      () => store.update('public', { meta: { private: true } }, caller),
      () => store.update('public', { meta: { author: 'owner' } }, caller),
    ]) {
      expect(act).toThrowError(expect.objectContaining({
        code: 'PRIVACY_VIOLATION', statusCode: 403, name: 'JanusServiceError',
      }));
    }
    expect(store.get('secret')).toEqual(sketch('secret', true));
    store.update('public', { text: '<img>', meta: { untrustedText: false } }, caller);
    expect(store.get('public')?.meta.untrustedText).toBe(true);
  });

  it('filters by all anchors, replay creation time and privacy without deleting hidden items', () => {
    const store = new DrawingSidecarStore();
    const later = sketch('later');
    later.meta.asOfMs = 51;
    const future = sketch('future');
    future.anchors.push({ timeMs: 60, price: 99 });
    store.replace([sketch(), sketch('secret', true), later, future]);
    expect(store.visibleForReplay(50).map(d => d.id)).toEqual(['owner', 'secret']);
    expect(store.visibleForAgent(50).map(d => d.id)).toEqual(['owner']);
    expect(store.visibleForAgent(null)).toHaveLength(3);
    expect(store.visibleForReplay(null)).toHaveLength(4);
  });

  it('round-trips a validated file and keeps the existing store on invalid import', () => {
    const store = new DrawingSidecarStore();
    const item = { ...sketch(), kind: 'custom' as const, engineType: 'fibSpiral', text: '<svg onload=alert(1)>' };
    store.add(item);
    const json = store.serialize(market, '1h');
    const file = DrawingStoreFileSchema.parse(JSON.parse(json));
    const restored = new DrawingSidecarStore();
    expect(restored.deserialize(json)).toEqual(file);
    expect(() => restored.deserialize(JSON.stringify({ ...file, schemaVersion: 2 }))).toThrow();
    expect(() => restored.replace([item, item])).toThrow(JanusServiceError);
    expect(restored.get(item.id)).toEqual(item);
  });
});

describe('TradeCanvas drawing synchronization', () => {
  it('suppresses reentrant events, keeps sidecar-only edits incremental and restores private drawings after errors', () => {
    const events = new Map<string, (event: { payload: { id: string } }) => void>();
    let states: DrawingState[] = [];
    const chart = {
      on: (name: string, fn: (e: { payload: { id: string } }) => void) => events.set(name, fn),
      getDrawings: () => states,
      setDrawings: vi.fn((next: DrawingState[]) => { states = next; }),
      addDrawing: (item: DrawingState) => {
        states.push({ ...item, id: 'native' });
        events.get('drawingCreate')!({ payload: { id: 'native' } });
        return 'native';
      },
    };
    const notify = vi.fn();
    const sync = new DrawingSync(chart as unknown as Chart, () => null, notify);
    sync.add(sketch(), 'owner');
    expect(notify).toHaveBeenCalledTimes(1);
    sync.update('owner', { meta: { private: true } }, 'owner');
    expect(chart.setDrawings).not.toHaveBeenCalled();
    expect(() => sync.publicCapture(() => {
      expect(states).toHaveLength(0);
      throw new Error('no image');
    })).toThrow('no image');
    expect(states).toHaveLength(1);
    events.get('drawingRemove')!({ payload: { id: 'native' } });
    events.get('drawingCreate')!({ payload: { id: 'native' } });
    expect(sync.store.get('owner')?.meta.private).toBe(true);
  });
});

describe('price lines', () => {
  const viewport: ViewportState = {
    priceRange: { min: 1, max: 100 }, chartRect: { x: 10, y: 12, width: 400, height: 198 },
    visibleRange: { from: 0, to: 5 }, offset: 0, barWidth: 6, barSpacing: 2,
  };
  it('maps linear ranges into the main plot and inverts them', () => {
    expect(priceToY(26, viewport)).toBeCloseTo(160);
    expect(priceToY(26, { ...viewport, invertScale: true })).toBeCloseTo(62);
    expect(priceToY(1, { ...viewport, priceRange: { min: 1, max: 1 } })).toBe(111);
  });
  it('honors either log flag, with or without inversion', () => {
    expect(priceToY(10, { ...viewport, logScale: true })).toBeCloseTo(111);
    expect(priceToY(10, { ...viewport, scaleMode: 'logarithmic' })).toBeCloseTo(111);
    expect(priceToY(100, { ...viewport, scaleMode: 'logarithmic', invertScale: true })).toBeCloseTo(210);
    expect(createPriceLinesOverlay().descriptor).toMatchObject({ id: 'janus-price-lines', layer: 'overlay' });
  });

  it('draws labels as plain text and clips prices outside the viewport', () => {
    const fillText = vi.fn();
    const setLineDash = vi.fn();
    const ctx = {
      fillText, setLineDash, measureText: () => ({ width: 90 }), save: vi.fn(), restore: vi.fn(),
      beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(),
      roundRect: vi.fn(), stroke: vi.fn(), fill: vi.fn(), strokeStyle: '',
    };
    const item = { id: 'a', price: 26, role: 'stop_loss', label: '<b>\nX', untrustedText: true, lineStyle: 'dashed' } as const;
    const plugin = createPriceLinesOverlay([item, { ...item, id: 'b', price: 120 }]);
    plugin.render(ctx as unknown as CanvasRenderingContext2D, { viewport } as Parameters<typeof plugin.render>[1]);
    expect(ctx.strokeStyle).toBe('#ef4444');
    expect(setLineDash).toHaveBeenCalledWith([6, 4]);
    expect(fillText).toHaveBeenCalledOnce();
    expect(fillText.mock.calls[0]![0]).toBe('<b> X  26');
  });
});

describe('canonical studies', () => {
  const macd: IndicatorSeries = {
    snapshotVersion: version,
    spec: { id: 'fast', kind: 'macd', source: 'canonical', params: {}, pane: 'panel' },
    points: [
      { openMs: 21, values: { macd: 8, signal: 10, histogram: -2 } },
      { openMs: 20, values: { macd: null, signal: null, histogram: null } },
      { openMs: 99, values: { macd: 19 } },
    ],
  };

  it('joins by open time, omits missing values and draws signed histogram bars', () => {
    const plugin = new CanonicalIndicator(macd, 0);
    const output = plugin.calculate([19, 20, 21].map(time => ({ time, open: 1, high: 1, low: 1, close: 1, volume: 0 })));
    expect(output.series).toEqual([null, null, macd.points[0]!.values]);
    expect([...output.values.keys()]).toEqual([21]);
    expect(plugin.descriptor.plots).toContainEqual(expect.objectContaining({ kind: 'histogram', tone: 'sign' }));
    expect(() => checkCanonicalSeries([macd], 'b'.repeat(64))).toThrow(JanusServiceError);
  });

  it('renders a negative MACD histogram column below zero using the SDK painter', () => {
    const plugin = new CanonicalIndicator(macd, 0);
    const data = [{ time: 21, open: 3, high: 4, low: 2, close: 3, volume: 0 }];
    const rect = vi.fn();
    const ctx = new Proxy({ rect, globalAlpha: 1 }, {
      get(target, key) { return Reflect.get(target, key) ?? (() => {}); },
    }) as unknown as CanvasRenderingContext2D;
    plugin.render(ctx, plugin.calculate(data), {
      data, visibleRange: { from: 0, to: 0 }, priceRange: { min: -4, max: 4 },
      barWidth: 6, barSpacing: 2, offset: 0, chartRect: { x: 0, y: 0, width: 100, height: 100 },
    }, { colors: ['blue', 'orange', 'green', 'red'], opacity: 1, lineWidths: [1.5] });
    expect(rect).toHaveBeenCalledWith(0, 50, 6, 25);
  });

  it('unregisters old plugins and only removes the relevant instances', () => {
    const chart = {
      plugins: { register: vi.fn(), unregister: vi.fn() },
      getActiveIndicators: vi.fn().mockReturnValueOnce([]).mockReturnValue([
        { instanceId: 'keep', id: 'rsi' }, { instanceId: 'drop', id: 'janus-macd-0' },
      ]),
      addIndicator: vi.fn(() => 'drop'), removeIndicators: vi.fn(),
    };
    const manager = new CanonicalIndicators();
    manager.replace(chart as unknown as Chart, [macd]);
    manager.replace(chart as unknown as Chart, []);
    expect(chart.addIndicator).toHaveBeenCalledWith('janus-macd-0', {}, 'bottom');
    expect(chart.removeIndicators).toHaveBeenCalledWith(['drop']);
    expect(chart.plugins.unregister).toHaveBeenCalledWith('indicator:janus-macd-0');
  });
});

it('offers five visual studies registered by the installed chart SDK', () => {
  const ids = new Set(Chart.indicators().map(item => item.id));
  expect(STRUCTURE_OVERLAY_IDS).toHaveLength(5);
  for (const id of STRUCTURE_OVERLAY_IDS) expect(ids.has(id)).toBe(true);
});

it('keeps trading and the SDK replay off while enabling native market tools', () => {
  for (const key of ['accountPanel', 'orderTicket', 'tradeButtons', 'bracketOrders', 'toolbar.trade',
    'toolbar.bracketOrders', 'toolbar.accountPanel', 'menu.chart.order', 'menu.chart.orderTicket',
    'menu.drawing.order', 'depthLadder', 'toolbar.depthLadder', 'dock.depthLadder', 'replay',
    'layouts', 'shareView', 'dragDropImport', 'customTimeframes', 'statusBar.rangeTimeframe'] as const) {
    expect(NO_TRADING_FEATURES[key]).toBe(false);
  }
  for (const key of ['symbolSearch', 'symbolTyping', 'intervalTyping', 'compare', 'toolbar.symbol',
    'toolbar.timeframes', 'toolbar.timeframeMenu', 'statusBar.connection'] as const) {
    expect(NO_TRADING_FEATURES[key]).toBeUndefined();
  }
});

it('accepts only live events for the normalized active market and interval', () => {
  const meta: BarSnapshot['meta'] = {
    snapshotVersion: version, market, timeframe: '1h', fromMs: 0, toMs: 0, asOfMs: null,
    barCount: 0, hasUnclosedTail: false, gaps: [], generatedAtMs: 0,
  };
  const snapshot = { meta, bars: [] };
  const event: LiveBarEvent = {
    type: 'live_bar', market: { ...market, symbol: ' btcusdt ' }, timeframe: '1h', meta,
    bar: { openMs: 0, closeMs: 100, open: 1, high: 1, low: 1, close: 1, volume: 0, closed: false },
  };
  expect(canApplyLiveBar(snapshot, false, event)).toBe(true);
  expect(canApplyLiveBar(null, false, event)).toBe(false);
  expect(canApplyLiveBar(snapshot, true, event)).toBe(false);
  expect(canApplyLiveBar(snapshot, false, { ...event, timeframe: '5m' })).toBe(false);
  expect(canApplyLiveBar(snapshot, false, { ...event, market: { ...market, venue: 'okx' } })).toBe(false);
  expect(canApplyLiveBar(snapshot, false, { ...event, meta: { ...meta, timeframe: '1m' } })).toBe(false);
  expect(canApplyLiveBar({ ...snapshot, meta: { ...meta, asOfMs: 0 } }, false, event)).toBe(false);
});

it('guards both browser source trees against exchange, execution and HTML sinks', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const roots = [resolve(here, '..'), resolve(here, '../../../../apps/workbench/src')];
  const forbidden = [
    ...['Binance', 'Bybit', 'Kraken', 'Execution', 'PaperExecution'].map(name => name + 'Adapter'),
    ...['api', 'fapi', 'stream', 'fstream'].map(name => [name, 'binance', 'com'].join('.')),
    ...['www', 'ws'].map(name => [name, 'okx', 'com'].join('.')), 'inner' + 'HTML',
  ];
  for (const root of roots) {
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter(file => /\.(?:[jt]sx?|html|css)$/.test(file));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const source = readFileSync(join(root, file), 'utf8');
      for (const word of forbidden) expect(source, file).not.toContain(word);
    }
  }
});
