import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, expectTypeOf, it, onTestFinished, vi } from 'vitest';
import {
  checkTheme, createTheme, TypedEventBus, Vela, type IChartRenderer, type IndicatorModel, type SerializedDrawing,
} from '@luxalgo/vela';
import { SecondaryDrawings } from '../secondaryDrawings.js';
import en from '@luxalgo/vela/locales/en';
import zhHans from '@luxalgo/vela/locales/zh-Hans';
import { createTranslator, registeredLocales, registerLocale, widgetActions } from '@luxalgo/vela/plugin';
import {
  DrawingKindSchema, DrawingStoreFileSchema, JanusServiceError,
  type DrawingIR, type DrawingKind, type IndicatorSeries, type PriceLineOverlay,
} from '@tragent-janus/protocol';
import {
  CANONICAL_OVERLAY_TYPE, CANONICAL_PANEL_TYPE, checkCanonicalSeries, defaultResolveSymbolIcon,
  Dialog, disposeWithin, drawingIrToSerialized, DrawingSidecarStore, ensureVelaZhLocale, extractBaseAsset,
  iconEl, kindToVelaType, msg, PRICE_LINES_TYPE, registerIcon, registerWidgetAction, resetVelaLocaleForTests,
  resolveAssetIconDataUri, resolveVenueIconDataUri, sanitizeOverlayLabel, serializedToDrawingIr,
  SUPPLEMENTAL_ZH_HANS, VELA_THEME_INPUTS, VELA_THEMES, VelaCanonicalManager, VelaDrawingSync, velaTypeToKind,
  type DialogOptions, type WidgetActionDescriptor,
} from '../index.js';

const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;
const version = 'a'.repeat(64);

describe('local symbol icons', () => {
  function localSvg(uri: string, size: number) {
    const prefix = 'data:image/svg+xml;charset=utf-8,';
    expect(uri.startsWith(prefix + '%3Csvg')).toBe(true);
    const svg = decodeURIComponent(uri.slice(prefix.length));
    expect(svg).toContain(`width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"`);
    expect(svg).not.toMatch(/https?:\/\/|(?:href|src)\s*=|url\(/i);
    return svg;
  }

  it.each([
    ['BTCUSDT', 'BTC'], ['BTC-USDT', 'BTC'], ['BTC-USDT-SWAP', 'BTC'], ['BTC/USDT', 'BTC'],
    ['ETHUSDT.P', 'ETH'], ['BINANCE:BTCUSDT', 'BTC'], ['OKX_PERP:SOL-USDT-SWAP', 'SOL'],
    ['BTCUSDC', 'BTC'], [' btc_usdc_swap ', 'BTC'], ['ethfdusd.perp', 'ETH'], ['BTCBUSD', 'BTC'], ['BTCUSD', 'BTC'],
    ['SHIBUSD', 'SHIB'], ['BNBUSD', 'BNB'], ['USDC', 'USDC'], ['1INCHUSDT', '1INCH'],
  ])('extracts the base of %s', (ticker, base) => {
    expect(extractBaseAsset(ticker)).toBe(base);
  });

  it('renders distinct circular badges for major assets and compact venue marks', () => {
    const assets = 'BTC ETH SOL XRP DOGE ADA LINK AVAX DOT BNB SUI ARB OP LTC TON PEPE SHIB'.split(' ');
    const icons = assets.map(asset => {
      const uri = resolveAssetIconDataUri(asset + 'USDT');
      const svg = localSvg(uri, 32);
      expect(svg).toContain('<circle cx="16" cy="16" r="16"');
      expect(svg).not.toContain('<text');
      expect(defaultResolveSymbolIcon({ ticker: asset + '-USDC', prefix: 'OKX' })).toBe(uri);
      return uri;
    });
    expect(new Set(icons).size).toBe(assets.length);
    const binance = resolveVenueIconDataUri('binance');
    const okx = resolveVenueIconDataUri('okx');
    expect(localSvg(binance, 24)).not.toBe(localSvg(okx, 24));
    expect(resolveVenueIconDataUri('okx')).toBe(okx);
  });

  it('encodes a fallback only once across venues and keeps ticker markup out of the SVG', () => {
    const encode = vi.spyOn(globalThis, 'encodeURIComponent');
    onTestFinished(() => { encode.mockRestore(); });
    const first = resolveAssetIconDataUri('zetausdt');
    const second = defaultResolveSymbolIcon({ ticker: 'ZETA-USDC-SWAP', provider: 'okx_perp' });
    expect(encode).toHaveBeenCalledOnce();
    expect(second).toBe(first);
    expect(localSvg(first, 32)).toContain('>ZET</text>');
    expect(localSvg(resolveAssetIconDataUri('X<&Y>"Z/USDT'), 32)).toContain('>XYZ</text>');
    expect(localSvg(resolveAssetIconDataUri(''), 32)).toContain('>?</text>');
  });
});

it('exposes typed UI primitives and the native action registry through the adapter', () => {
  expectTypeOf<DialogOptions>().not.toBeAny();
  expectTypeOf<DialogOptions>().toEqualTypeOf<NonNullable<ConstructorParameters<typeof Dialog>[0]>>();
  for (const item of [Dialog, registerIcon, iconEl, disposeWithin]) expect(item).toBeTypeOf('function');
  const action: WidgetActionDescriptor = {
    id: 'janus-test-action', target: 'sidebar', label: msg('janus.test', 'Test'), run: vi.fn(),
  };
  onTestFinished(registerWidgetAction(action));
  expect(widgetActions('sidebar')).toContain(action);
});

function sketch(id: string, isPrivate = false): DrawingIR {
  return {
    id, kind: 'horizontal_line', anchors: [{ timeMs: 50, price: 100 }],
    style: { color: 'blue', lineWidth: 2, lineStyle: 'dotted' }, visible: true, locked: false,
    meta: { author: 'owner', private: isPrivate, untrustedText: false, createdAtMs: 10, updatedAtMs: 10 },
  };
}

describe('DrawingSidecarStore', () => {
  const types = {
    trend_line: 'trendline', horizontal_line: 'hline', horizontal_ray: 'hray', vertical_line: 'vline',
    ray: 'ray', extended_line: 'extendedline', parallel_channel: 'parallelchannel', rectangle: 'box',
    fib_retracement: 'fibretracement', fib_extension: 'fibextension', text: 'text', callout: 'callout',
    price_range: 'infoline', date_range: 'datepricerange', risk_reward: 'position', custom: 'pitchfork',
  } satisfies Record<DrawingKind, string>;

  it.each(DrawingKindSchema.options)('round-trips %s through its Vela tool', kind => {
    const type = types[kind];
    expect(kindToVelaType(kind, kind === 'custom' ? type : undefined)).toBe(type);
    expect(velaTypeToKind(type)).toBe(kind);
    expect(kindToVelaType(velaTypeToKind(type), type)).toBe(type);
  });

  it('preserves unknown native tools and defaults an unspecified custom tool to a trend line', () => {
    expect(kindToVelaType('custom')).toBe('trendline');
    const item: DrawingIR = {
      ...sketch('custom'), kind: 'custom', engineType: 'futureTool', text: '<svg>',
      options: { extend: true }, paneId: 'secondary',
    };
    const doc = drawingIrToSerialized(item, 'native', 3);
    expect(doc).toMatchObject({
      id: 'native', type: 'futureTool', paneId: 'secondary', zIndex: 3,
      anchors: [{ time: 50, price: 100 }], text: { value: '<svg>' }, props: item.options,
    });
    expect(serializedToDrawingIr(doc)).toMatchObject({
      kind: 'custom', engineType: 'futureTool', anchors: item.anchors, text: item.text, options: item.options,
    });
  });

  it('merges nested patches, rebinds ids without collisions and removes both directions', () => {
    const store = new DrawingSidecarStore();
    const id = store.add({ ...sketch('line'), options: { extend: true, label: 'old' } });
    store.bind(id, 'first');
    store.bind(id, 'second');
    expect(() => store.bind('other', 'second')).toThrow(JanusServiceError);
    expect([...store.engineToIrId]).toEqual([['second', id]]);
    expect([...store.irToEngineId]).toEqual([[id, 'second']]);
    expect(store.update(id, {
      style: { color: 'red' }, options: { label: 'new' }, meta: { tag: 'note', private: true },
    }, 'owner')).toBe(true);
    expect(store.get(id)).toMatchObject({
      style: { color: 'red', lineWidth: 2, lineStyle: 'dotted' }, options: { extend: true, label: 'new' },
      meta: { author: 'owner', createdAtMs: 10, tag: 'note', private: true },
    });
    expect(store.remove(id, 'owner')).toBe(true);
    expect(store.get(id)).toBeUndefined();
    expect(store.irToEngineId.size + store.engineToIrId.size).toBe(0);
    expect(store.update(id, {}, 'owner')).toBe(false);
    expect(store.remove(id, 'owner')).toBe(false);
  });

  it.each(['agent', 'mcp'] as const)('rejects private access and privilege spoofing by %s', caller => {
    const store = new DrawingSidecarStore();
    const secret = sketch('secret', true);
    const visible = sketch('public');
    const own = sketch('new');
    own.meta.author = caller;
    store.replace([secret, visible]);
    for (const attempt of [
      () => store.update(secret.id, { meta: { private: false } }, caller),
      () => store.remove(secret.id, caller),
      () => store.add({ ...own, id: secret.id }, caller),
      () => store.add(sketch('spoof'), caller),
      () => store.add({ ...own, meta: { ...own.meta, private: true } }, caller),
      () => store.update(visible.id, { text: 'changed' }, caller),
      () => store.remove(visible.id, caller),
      () => store.update(visible.id, { meta: { private: true } }, caller),
      () => store.update(visible.id, { meta: { author: 'owner' } }, caller),
    ]) {
      expect(attempt).toThrowError(expect.objectContaining({
        name: 'JanusServiceError', code: 'PRIVACY_VIOLATION', statusCode: 403,
      }));
    }
    expect(store.visibleForReplay(null)).toEqual([secret, visible]);
  });

  it.each(['agent', 'mcp'] as const)('forces untrusted text on %s writes and preserves creation time', caller => {
    const store = new DrawingSidecarStore();
    const item = sketch('note');
    item.meta.author = caller;
    store.add(item, caller);
    expect(store.get(item.id)?.meta.untrustedText).toBe(true);
    const original = sketch('public');
    original.meta.author = caller;
    original.meta.asOfMs = 50;
    store.add(original);
    store.update(original.id, {
      text: '<b>note</b>', meta: { untrustedText: false, createdAtMs: 0, asOfMs: null },
    }, caller);
    expect(store.get(original.id)).toMatchObject({
      text: '<b>note</b>', meta: { untrustedText: true, createdAtMs: 10, asOfMs: 50 },
    });
  });

  it('includes the cutoff, checks every anchor and replay stamp, and keeps hidden originals', () => {
    const store = new DrawingSidecarStore();
    const now = sketch('now');
    now.meta.asOfMs = 50;
    const later = sketch('later');
    later.meta.asOfMs = 51;
    const future = sketch('future');
    future.anchors.push({ timeMs: 51, price: 10 });
    const secret = sketch('secret', true);
    store.replace([now, secret, later, future]);
    expect(store.visibleForReplay(50)).toEqual([now, secret]);
    expect(store.visibleForAgent(50)).toEqual([now]);
    expect(store.visibleForAgent(null)).toEqual([now, later, future]);
    expect(store.visibleForReplay(null)).toEqual([now, secret, later, future]);
  });

  it('round-trips v1 JSON and rejects malformed, incompatible or duplicate records atomically', () => {
    const store = new DrawingSidecarStore();
    const item = { ...sketch('tool'), kind: 'custom' as const, engineType: 'brush', text: '<b>note' };
    const drawings = [item, sketch('secret', true)];
    store.replace(drawings);
    const json = store.serialize(market, '1h');
    const file = DrawingStoreFileSchema.parse(JSON.parse(json));
    expect(file).toEqual({ schemaVersion: 1, market, timeframe: '1h', drawings });
    const restored = new DrawingSidecarStore();
    expect(restored.deserialize(json)).toEqual(file);
    restored.bind(item.id, 'native');
    expect(() => restored.deserialize('{')).toThrow(SyntaxError);
    expect(() => restored.deserialize(JSON.stringify({ ...file, schemaVersion: 2 }))).toThrow();
    expect(() => restored.deserialize(JSON.stringify({ ...file, drawings: [{ ...item, anchors: [] }] }))).toThrow();
    expect(() => restored.deserialize(JSON.stringify({ ...file, drawings: [item, item] }))).toThrow(JanusServiceError);
    expect(restored.visibleForReplay(null)).toEqual(drawings);
    expect(restored.irToEngineId.get(item.id)).toBe('native');
  });
});

// Keep Vela's event bus, undo history, native plugins and indicator handles real.
// Only the renderer is headless. All bars are supplied inline.
async function createChart() {
  const noop = () => {};
  const port = {
    setToolbar: noop, showToolbar: noop, onDrawingIntent: () => noop, setSelection: noop, syncDrawings: noop,
    setExternalDrag: vi.fn<(docs: readonly SerializedDrawing[] | null) => void>(),
  };
  const renderer = {
    capabilities: { userDrawings: true, panes: true }, userDrawingsPort: port,
    mount: noop, destroy: noop, readFeature: noop, setBars: noop, getVisibleRange: () => null,
    onInputChange: noop, onRemoveIndicator: noop, onViewportChange: () => noop,
    ensurePane: noop, removePane: noop,
    mountIndicator: vi.fn((model: IndicatorModel) => ({ id: model.id })),
    updateIndicator: vi.fn<IChartRenderer['updateIndicator']>(),
    removeIndicator: vi.fn<IChartRenderer['removeIndicator']>(),
  };
  const data = [10, 20, 30, 40, 50, 60, 70].map(time => ({
    time, open: 7, high: 9, low: 5, close: 8, volume: 1,
  }));
  const chart = new Vela({} as HTMLElement, { data, volume: false, drawings: false }, {
    renderer: renderer as unknown as IChartRenderer,
  });
  const manager = new VelaCanonicalManager();
  onTestFinished(() => {
    manager.clear(chart);
    chart.destroy();
  });
  await chart.ready();
  return { chart, renderer, port, manager };
}

async function createDrawingSync() {
  const { chart, port } = await createChart();
  const notify = vi.fn();
  const sync = new VelaDrawingSync(chart, () => null, notify);
  onTestFinished(() => sync.dispose());
  return { chart, port, sync, notify };
}

it('restores secondary reviews from real Vela documents without losing edits or adopting reused native IDs', async () => {
  const { chart } = await createChart();
  const layers = new SecondaryDrawings();
  const item = sketch(crypto.randomUUID());
  item.text = 'AI';
  Object.assign(item.meta, { author: 'agent', tag: 'review:turn', untrustedText: true, asOfMs: 100 });
  const scope = 'BINANCE:BTCUSDT/1h';
  const id = layers.add(chart, scope, item, null);
  chart.drawings.update(id, { anchors: [{ time: 60, price: 120 }] });
  chart.drawings.show(id, false);
  layers.project(chart, scope, 99);
  expect(chart.drawings.all()).toEqual([]);
  expect(chart.drawings.canUndo()).toBe(false);
  const own = chart.drawings.add('hline', { anchors: [{ time: 40, price: 80 }] })!;
  layers.project(chart, scope, null);
  const restored = chart.drawings.all().flatMap(d => layers.read(d, scope, null));
  expect(restored).toHaveLength(2);
  expect(restored.find(d => d.id === own.id)?.meta.author).toBe('owner');
  expect(restored.find(d => d.id !== own.id)).toMatchObject({
    visible: false, text: 'AI', anchors: [{ timeMs: 60, price: 120 }],
    meta: { author: 'agent', tag: 'review:turn', untrustedText: true, asOfMs: 100 },
  });
});

describe('VelaDrawingSync', () => {
  it('suppresses synchronous event echoes but accepts native edits until disposed', async () => {
    const { chart, sync, notify } = await createDrawingSync();
    const native = vi.fn();
    chart.on('drawing:created', native);
    chart.on('drawing:edited', native);
    chart.on('drawing:removed', native);
    chart.on('drawing:replaced', native);
    const item = sketch('one');
    sync.add(item, 'owner');
    expect(sync.store.visibleForReplay(null)).toEqual([item]);
    sync.update(item.id, { style: { color: 'red' }, locked: true, visible: false }, 'owner');
    expect(chart.drawings.all()).toMatchObject([{ style: { lineColor: 'red' }, locked: true, visible: false }]);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(native).toHaveBeenCalled();
    native.mockClear();
    sync.update(item.id, { meta: { private: true } }, 'owner');
    expect(native).not.toHaveBeenCalled();
    sync.remove(item.id, 'owner');
    sync.replace([item]);
    expect(notify).toHaveBeenCalledTimes(5);
    expect(notify).toHaveBeenLastCalledWith([item]);
    const id = sync.store.irToEngineId.get(item.id)!;
    chart.drawings.update(id, { anchors: [{ time: 20, price: 22 }] });
    expect(sync.store.get(item.id)?.anchors).toEqual([{ timeMs: 20, price: 22 }]);
    expect(notify).toHaveBeenCalledTimes(6);
    sync.dispose();
    chart.drawings.remove(id);
    expect(notify).toHaveBeenCalledTimes(6);
  });

  it('masks only private drawings during capture without events or undo mutations, even on failure', async () => {
    const { chart, port, sync, notify } = await createDrawingSync();
    sync.add(sketch('public'), 'owner');
    sync.add(sketch('secret', true), 'owner');
    const before = chart.drawings.all();
    const secret = before.find(d => d.id === sync.store.irToEngineId.get('secret'))!;
    const emitted = vi.spyOn(TypedEventBus.prototype, 'emit');
    onTestFinished(() => { emitted.mockRestore(); });
    notify.mockClear();
    expect(chart.drawings.canUndo()).toBe(true);
    const checkMask = () => {
      expect(port.setExternalDrag).toHaveBeenLastCalledWith([{ ...secret, visible: false }]);
      expect(chart.drawings.all()).toEqual(before);
      return 'image';
    };
    expect(sync.publicCapture(checkMask)).toBe('image');
    expect(port.setExternalDrag).toHaveBeenLastCalledWith(null);
    expect(() => sync.publicCapture(() => {
      checkMask();
      throw new Error('capture failed');
    })).toThrow('capture failed');
    expect(port.setExternalDrag).toHaveBeenCalledTimes(4);
    expect(port.setExternalDrag).toHaveBeenLastCalledWith(null);
    expect(emitted.mock.calls.filter(([name]) => String(name).startsWith('drawing:'))).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
    expect(chart.drawings.all()).toEqual(before);
    expect(chart.drawings.canUndo()).toBe(true);
    chart.drawings.undo();
    expect(emitted).toHaveBeenCalledWith('drawing:history', { action: 'undo' });
    expect(chart.drawings.all()).toEqual(before.filter(d => d.id !== secret.id));
    expect(sync.store.get('secret')).toBeUndefined();
  });

  it('recovers the IR identity and privacy metadata on history-only undo and redo', async () => {
    const { chart, sync, notify } = await createDrawingSync();
    const secret = sketch('original', true);
    secret.meta.tag = 'personal';
    secret.meta.asOfMs = 50;
    sync.add(secret, 'owner');
    const engineId = sync.store.irToEngineId.get(secret.id)!;
    chart.drawings.remove(engineId);
    expect(sync.store.get(secret.id)).toBeUndefined();
    const history = vi.fn();
    chart.on('drawing:history', history);
    notify.mockClear();
    chart.drawings.undo();
    expect(history).toHaveBeenCalledWith({ action: 'undo' });
    expect(sync.store.engineToIrId.get(engineId)).toBe(secret.id);
    expect(sync.store.get(secret.id)?.meta).toMatchObject({
      author: 'owner', private: true, tag: 'personal', createdAtMs: 10, asOfMs: 50, untrustedText: false,
    });
    expect(sync.publicSerializedDrawings()).toEqual([]);
    chart.drawings.redo();
    expect(sync.store.get(secret.id)).toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(2);
  });
});

describe('VelaCanonicalManager', () => {
  const macd: IndicatorSeries = {
    snapshotVersion: version,
    spec: { id: 'fast', kind: 'macd', source: 'canonical', params: {}, pane: 'panel' },
    points: [
      { openMs: 70, values: { macd: 10, signal: 8, histogram: 2 } },
      { openMs: 50, values: { macd: 8, signal: 10, histogram: -2 } },
      { openMs: 60, values: { macd: 9, signal: 9, histogram: 0 } },
      { openMs: 20, values: { macd: null, signal: null, histogram: null } },
      { openMs: 30, values: { macd: 1, signal: 2, histogram: -1 } },
      { openMs: 40, values: { macd: 2, signal: 1, histogram: 1 } },
      { openMs: 99, values: { macd: 99, signal: 100, histogram: -1 } },
    ],
  };

  it('joins on openMs and renders signed MACD bars with nulls for missing, warm-up and gap rows', async () => {
    const { chart, manager, renderer } = await createChart();
    manager.replace(chart, [macd], [{ fromMs: 30, toMs: 40, missingBars: 2 }]);
    await chart.ready();
    const empty = [10, 20, 30, 40].map(time => ({ time, value: null }));
    expect(renderer.mountIndicator).toHaveBeenCalledOnce();
    const [model] = renderer.mountIndicator.mock.calls[0]!;
    expect(model).toMatchObject({
      title: 'Janus MACD · fast', native: { type: CANONICAL_PANEL_TYPE }, overlay: false,
      series: [
        { kind: 'line', title: 'macd', points: [
          ...empty, { time: 50, value: 8 }, { time: 60, value: 9 }, { time: 70, value: 10 },
        ] },
        { kind: 'line', title: 'signal', points: [
          ...empty, { time: 50, value: 10 }, { time: 60, value: 9 }, { time: 70, value: 8 },
        ] },
        { kind: 'histogram', title: 'histogram', style: { base: 0 }, points: [
          ...empty, { time: 50, value: -2, color: '#ef4444' },
          { time: 60, value: 0, color: '#22c55e' }, { time: 70, value: 2, color: '#22c55e' },
        ] },
      ],
    });
    expect(model.priceLines).toEqual([]);
  });

  it('adds dashed RSI thresholds and strips controls and bidi overrides from display text', async () => {
    expect(sanitizeOverlayLabel('\u0000 A\nB\u007fC\u009fD\u202aE\u202eF\u2066G\u2069 ')).toBe('A B C D E F G');
    const { chart, manager, renderer } = await createChart();
    manager.replace(chart, [{
      snapshotVersion: version, spec: { ...macd.spec, kind: 'rsi', id: '\u202efast\nRSI\u2069' },
      points: [{ openMs: 20, values: { rsi: 42 } }],
    }]);
    await chart.ready();
    expect(renderer.mountIndicator.mock.calls[0]![0]).toMatchObject({
      title: 'Janus RSI · fast RSI',
      priceLines: [{ price: 30, lineStyle: 'dashed' }, { price: 70, lineStyle: 'dashed' }],
    });
  });

  it('rejects mismatched versions, client studies and unknown canonical kinds', () => {
    expect(() => checkCanonicalSeries([macd], version)).not.toThrow();
    const invalid: IndicatorSeries[] = [
      { ...macd, snapshotVersion: 'b'.repeat(64) },
      { ...macd, spec: { ...macd.spec, source: 'client_visual' } },
      { ...macd, spec: { ...macd.spec, kind: 'unknown' } },
    ];
    for (const series of invalid) {
      expect(() => checkCanonicalSeries([macd, series], version)).toThrowError(
        expect.objectContaining({ name: 'JanusServiceError', code: 'INVALID_PARAMS', statusCode: 400 }),
      );
    }
  });

  it('patches duplicate study ids independently in place and honors user removal', async () => {
    const { chart, manager, renderer } = await createChart();
    const ema = (period: number, value: number): IndicatorSeries => ({
      snapshotVersion: version,
      spec: { id: 'ema', kind: 'ema', source: 'canonical', params: { period }, pane: 'overlay' },
      points: [{ openMs: 70, values: { ema: value } }],
    });
    manager.replace(chart, [ema(10, 1), ema(20, 2)]);
    await chart.ready();
    const [first, second] = chart.indicators();
    expect(first!.nativeType).toBe(CANONICAL_OVERLAY_TYPE);
    expect(first!.id).not.toBe(second!.id);
    const updated = [ema(11, 7), ema(21, 8)];
    manager.replace(chart, updated);
    expect(renderer.mountIndicator).toHaveBeenCalledTimes(2);
    expect(renderer.removeIndicator).not.toHaveBeenCalled();
    expect(chart.indicators()[0]).toBe(first);
    expect(chart.indicators()[1]).toBe(second);
    expect(renderer.updateIndicator).toHaveBeenCalledTimes(2);
    for (const [index, handle] of [first!, second!].entries()) {
      expect(renderer.updateIndicator).toHaveBeenCalledWith({ id: handle.id }, expect.objectContaining({
        kind: 'value', series: [expect.objectContaining({
          points: expect.arrayContaining([{ time: 70, value: 7 + index }]),
        })],
      }));
    }
    expect(manager.active(chart)).toEqual(updated);
    first!.remove();
    expect(manager.active(chart)).toEqual([updated[1]]);
    manager.clear(chart);
    expect(chart.indicators()).toEqual([]);
    expect(renderer.removeIndicator).toHaveBeenCalledTimes(2);
  });

  it('paints plain-text price labels at the last bar and clears both labels and lines', async () => {
    const { chart, manager, renderer } = await createChart();
    const line: PriceLineOverlay = {
      id: 'stop', role: 'stop_loss', price: 6, label: '<b>\nStop\u202e', untrustedText: true, lineStyle: 'dashed',
    };
    manager.setPriceLines(chart, []);
    expect(chart.indicators()).toEqual([]);
    manager.setPriceLines(chart, [line]);
    await chart.ready();
    const [model] = renderer.mountIndicator.mock.calls[0]!;
    expect(model).toMatchObject({
      native: { type: PRICE_LINES_TYPE }, legend: false,
      priceLines: [{ title: '<b> Stop', price: 6, color: '#ef4444', lineStyle: 'dashed' }],
      labels: [{ text: '<b> Stop', xloc: 'bar_time', x: 70, yloc: 'price', y: 6, color: '#ef4444' }],
    });
    expect(manager.active(chart)).toEqual([]);
    manager.setPriceLines(chart, []);
    expect(renderer.updateIndicator).toHaveBeenLastCalledWith({ id: model.id }, expect.objectContaining({
      labels: [], priceLines: [],
    }));
    manager.clear(chart);
    expect(renderer.removeIndicator).toHaveBeenCalledWith({ id: model.id });
    expect(chart.indicators()).toEqual([]);
  });
});

describe('Vela localization and themes', () => {
  it('covers exactly 2702/2702 English catalog keys with nonempty Simplified Chinese messages', () => {
    const catalog = Object.keys(en.messages).sort();
    const merged = { ...zhHans.messages, ...SUPPLEMENTAL_ZH_HANS };
    expect(catalog).toHaveLength(2702);
    expect(Object.keys(merged).sort()).toEqual(catalog);
    expect(Object.entries(merged).filter(([, value]) => !value?.trim())).toEqual([]);
  });

  it('registers both packs once for zh-CN and disposes them without disturbing other registrations', () => {
    resetVelaLocaleForTests();
    onTestFinished(resetVelaLocaleForTests);
    const before = registeredLocales();
    const shipped = 'chart.a11y.keyboardHelp';
    const extra = 'widget.topbar.fullscreen';
    const translate = (key: string) => createTranslator({ locale: 'zh-CN' }).t(msg(key, 'fallback'));
    ensureVelaZhLocale();
    expect(registeredLocales()).toContain('zh-Hans');
    expect(translate(shipped)).toBe(zhHans.messages[shipped]);
    expect(translate(extra)).toBe(SUPPLEMENTAL_ZH_HANS[extra]);
    // registeredLocales() deduplicates tags. An override detects accidental re-registration.
    const off = registerLocale({ locale: 'zh-Hans', messages: { [shipped]: 'host', [extra]: 'host' } });
    try {
      ensureVelaZhLocale();
      expect([translate(shipped), translate(extra)]).toEqual(['host', 'host']);
      resetVelaLocaleForTests();
      expect(translate(extra)).toBe('host');
    } finally {
      off();
    }
    expect(registeredLocales()).toEqual(before);
    expect([translate(shipped), translate(extra)]).toEqual(['fallback', 'fallback']);
    ensureVelaZhLocale();
    expect(translate(extra)).toBe(SUPPLEMENTAL_ZH_HANS[extra]);
  });

  it.each(['dark', 'light', 'graphite', 'midnight'] as const)('validates and builds the %s preset', preset => {
    const input = VELA_THEME_INPUTS[preset];
    expect(checkTheme(input)).toEqual([]);
    expect(VELA_THEMES[preset]).toEqual(createTheme(input));
  });
});

describe('browser source and license guards', () => {
  const adapter = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const workbench = resolve(adapter, '../../apps/workbench-vela');

  it('keeps both source trees, manifests, notice and entry page free of forbidden dependencies and sinks', () => {
    // The guard scans itself as well as the other tests.
    const forbidden = [
      new RegExp('pine' + 'ts', 'i'),
      /@luxalgo\/vela\/providers\//i,
      /(?:f?api|f?stream)\.binance\.com/i,
      /(?:www|ws)\.okx\.com/i,
      new RegExp('inner' + 'HTML', 'i'),
      /['"]?\battribution['"]?\s*:\s*false\b/i,
    ];
    for (const root of [adapter, workbench]) {
      const entries = readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true });
      const files = entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
      expect(files.length).toBeGreaterThan(0);
      files.push(join(root, 'package.json'), join(root, root === adapter ? 'NOTICE' : 'index.html'));
      for (const file of files) {
        const source = readFileSync(file, 'utf8');
        for (const pattern of forbidden) expect(source, file).not.toMatch(pattern);
      }
    }
  });

  it('restricts connections to self and the local WebSocket bridge and retains the Vela notice', () => {
    const html = readFileSync(join(workbench, 'index.html'), 'utf8');
    const csp = html.match(/<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i)?.[0];
    const directives = csp?.match(/\bcontent="([^"]*)"/i)?.[1]?.split(';').map(value => value.trim());
    expect(directives).toContain("connect-src 'self' ws://127.0.0.1:*");
    const notice = readFileSync(join(adapter, 'NOTICE'), 'utf8');
    expect(notice).toContain('Vela');
    expect(notice).toMatch(/Apache\s+License/);
  });
});
