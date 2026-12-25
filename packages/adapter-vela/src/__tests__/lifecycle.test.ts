import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  sharedBarStore, sidePanels, TypedEventBus, widgetAttachments,
  type DrawingsDocument, type MarketSwitch, type OHLCV, type ScriptingEngine, type SerializedDrawing,
  type SidePanelHeader, type VelaEventMap,
} from '@luxalgo/vela';
import { getNativeIndicator, registeredLocales, unregisterNativeIndicator } from '@luxalgo/vela/plugin';
import {
  ensureLayout, layoutForGrid, registerBuiltinLayouts, type LayoutDefinition, type SyncKind, type SyncOptions,
  type SyncSetting, type VelaWorkspaceOptions, type WorkspaceEventMap,
} from '@luxalgo/vela/workspace';
import type { BarSnapshot, DrawingIR, EventMarkOverlay, IndicatorSeries, LiveBarEvent } from '@tragent-janus/protocol';
import {
  CANONICAL_OVERLAY_TYPE, CANONICAL_PANEL_TYPE, drawingIrToSerialized, PRICE_LINES_TYPE,
  registerSidePanel, resetVelaLocaleForTests, resolveAssetIconDataUri, resolveVenueIconDataUri,
  VELA_THEMES, VelaAdapter, VelaDrawingSync, type SidebarComposition, type SidePanelDescriptor,
  type VelaAdapterFeedBridge, type VelaAdapterOptions, type WidgetContext,
} from '../index.js';

// Leave the SDK's layout registry, state validation, event buses and contributions intact.
vi.mock('@luxalgo/vela/workspace', async importOriginal => ({
  ...await importOriginal<typeof import('@luxalgo/vela/workspace')>(),
  get VelaWorkspace() { return TestWorkspace; },
}));

class TestChart extends TypedEventBus<VelaEventMap> {
  market = { symbol: 'BINANCE:BTCUSDT', timeframe: '1h', offline: false, bars: 320 };
  data = {
    canonicalSymbol: (symbol: string) => symbol,
    resolve: (symbol: string) => {
      const [provider, ticker] = symbol.split(':');
      return provider && ticker ? { provider: provider.toLowerCase(), ticker } : null;
    },
  };
  ready(): Promise<void> { return Promise.resolve(); }
  setMarket = vi.fn(async (next: MarketSwitch) => {
    const prev = this.market;
    const { symbol = prev.symbol, timeframe = prev.timeframe, bars = prev.bars } = next;
    this.market = { symbol, timeframe, bars, offline: next.data !== undefined };
    if (symbol !== prev.symbol || timeframe !== prev.timeframe) {
      this.emit('market:changed', { symbol, timeframe, prev });
    }
  });
  get lastSwitch() { return this.setMarket.mock.lastCall![0]; }
  getVisibleRange = vi.fn(() => null);
  marks = { defineGroup: vi.fn(), set: vi.fn() };
  document: DrawingsDocument = { version: 1, drawings: [] };
  drawings = {
    all: () => this.document.drawings,
    add: (type: string, init: Partial<SerializedDrawing>) => {
      const doc = { ...init, id: 'd' + (this.document.drawings.length + 1), type,
        createdAt: 123, visible: true, locked: false, zIndex: 1 } as SerializedDrawing;
      this.document.drawings.push(doc);
      this.emit('drawing:created', { id: doc.id });
      return doc;
    },
    remove: (id: string) => {
      this.document.drawings = this.document.drawings.filter(d => d.id !== id);
      this.emit('drawing:removed', { id });
    },
    toJSON: () => structuredClone(this.document),
    fromJSON: (doc: DrawingsDocument) => {
      this.document = structuredClone(doc);
      this.emit('drawing:replaced', { cause: 'load' });
    },
    setExternalDrag: vi.fn<(docs: readonly SerializedDrawing[] | null) => void>(),
  };
  private handles = new Map<string, { id: string; remove: () => void }>();
  addNativeIndicator = vi.fn((type: string, options?: { inputs?: Record<string, unknown> }) => {
    const id = type + '-' + this.handles.size;
    const handle = {
      id, nativeType: type, visible: true, inputValues: () => options?.inputs ?? {},
      setVisible(value: boolean) { this.visible = value; },
      remove: () => { this.handles.delete(id); },
    };
    this.handles.set(id, handle);
    return handle;
  });
  indicators() { return [...this.handles.values()]; }
  renderer = { screenshotCanvas: vi.fn<() => HTMLCanvasElement | null>(() => null) };
  registerEngine = vi.fn();
}

class TestCell {
  priceStyle = 'candles';
  setPriceStyle(style: string) { this.priceStyle = style; }
  addCompare(symbol: string, scale = 'same') { this.chart.addNativeIndicator('compare', { inputs: { symbol, scale } }); }
  chart = new TestChart();
  host = {
    querySelectorAll: () => [
      { style: { pointerEvents: 'none' }, getBoundingClientRect: () => ({ width: 100 }) },
      { style: { pointerEvents: 'auto' }, getBoundingClientRect: () => ({ width: 400 }), getContext: () => null },
    ],
  };
  constructor(readonly id: string) {}
}

class TestWorkspace extends TypedEventBus<WorkspaceEventMap> {
  layout!: LayoutDefinition;
  root: { parentElement: unknown };
  private grid: TestCell[] = [];
  private activeId = 'c1';
  private settings: SyncOptions;
  // Keep the underlying setter observable after the adapter wraps the toolbar entry point.
  nativeSet = vi.fn((kind: SyncKind, setting: SyncSetting) => { this.settings[kind] = setting; });
  sync = { set: this.nativeSet, get: (kind: SyncKind) => this.settings[kind] };
  restoreState = vi.fn();
  applyState = this.restoreState;
  setTheme = vi.fn();
  refreshActions = vi.fn();
  destroy = vi.fn();

  constructor(container: unknown, readonly options: VelaWorkspaceOptions) {
    super();
    this.root = { parentElement: container };
    this.settings = { ...options.sync };
    registerBuiltinLayouts();
    this.setLayout(String(options.layout));
  }
  get active() { return this.cell(this.activeId)!; }
  get chart() { return this.active.chart; }
  cells() { return this.grid; }
  cell(id: string) { return this.grid.find(cell => cell.id === id); }
  setActiveCell(id: string) { this.activeId = id; }
  swapCells(a: string, b: string) {
    const first = this.grid.indexOf(this.cell(a)!);
    const second = this.grid.indexOf(this.cell(b)!);
    [this.grid[first], this.grid[second]] = [this.grid[second]!, this.grid[first]!];
  }
  setLayout(layout: string) {
    this.layout = ensureLayout(layout)!;
    for (const cell of this.grid.splice(this.layout.cells.length)) this.emit('cell:destroyed', { id: cell.id });
    for (const { id } of this.layout.cells.slice(this.grid.length)) {
      this.grid.push(new TestCell(id));
      this.emit('cell:created', { id });
    }
    this.emit('layout:changed', { layout });
  }
}

const version = 'a'.repeat(64);
const snapshot: BarSnapshot = {
  bars: [0, 100, 200].map(openMs => ({
    openMs, closeMs: openMs + 100, open: 7, high: 9, low: 5, close: 8, volume: 3, closed: true,
  })),
  meta: {
    market: { venue: 'okx', marketType: 'perp', symbol: 'ETH-USDT' }, timeframe: '1h',
    fromMs: 0, toMs: 200, asOfMs: null, barCount: 3, gaps: [], hasUnclosedTail: false,
    generatedAtMs: 300, snapshotVersion: version,
  },
};
const symbol = 'OKX_PERP:ETH-USDT';
const bars: OHLCV[] = snapshot.bars.map(({ openMs, open, high, low, close, volume }) =>
  ({ time: openMs, open, high, low, close, volume }));
const series: IndicatorSeries = {
  snapshotVersion: version,
  spec: { id: 'ema', kind: 'ema', params: { period: 20 }, source: 'canonical', pane: 'overlay' },
  points: snapshot.bars.map(bar => ({ openMs: bar.openMs, values: { ema: bar.openMs + 8 } })),
};
const marks: EventMarkOverlay[] = snapshot.bars.map(({ closeMs }) => ({
  id: String(closeMs), timeMs: closeMs, group: 'events', title: '<b>\nNews', label: 'N',
  kind: 'news', untrustedText: true,
}));
const liveVersion = 'b'.repeat(64);
const tick: LiveBarEvent = {
  type: 'live_bar', market: snapshot.meta.market, timeframe: '1h',
  meta: { ...snapshot.meta, snapshotVersion: liveVersion },
  bar: { ...snapshot.bars[2]!, close: 6 },
  indicators: [{
    ...series, snapshotVersion: liveVersion,
    points: [...series.points.slice(0, 2), { openMs: 200, values: { ema: 206 } }],
  }],
};

function sketch(id: string, timeMs: number, isPrivate = false): DrawingIR {
  return {
    id, kind: 'text', anchors: [{ timeMs, price: 9 }], text: id, visible: true, locked: false,
    style: { color: 'red', lineWidth: 1, lineStyle: 'solid' },
    meta: { author: 'owner', private: isPrivate, untrustedText: false, createdAtMs: 0, updatedAtMs: 0 },
  };
}

function mount(options: VelaAdapterOptions = {}) {
  const adapter = new VelaAdapter({ renderer: 'canvas', ...options });
  onTestFinished(() => adapter.destroy());
  const events = {
    onViewportChange: vi.fn(), onDrawingChange: vi.fn(), onMarketChange: vi.fn(), onReplayChange: vi.fn(),
  };
  const dataset: DOMStringMap = {};
  const mounted = adapter.mount({ ownerDocument: { documentElement: { dataset } } }, events);
  const ws = adapter.getWorkspace() as unknown as TestWorkspace;
  return { adapter, ws, chart: ws.chart, events, dataset, mounted };
}

async function setup(options: VelaAdapterOptions = {}, offline = false) {
  const test = mount(options);
  await test.mounted;
  test.adapter.setSnapshot(snapshot, undefined, offline);
  await test.adapter.whenReady();
  return test;
}

const nativeTypes = [CANONICAL_OVERLAY_TYPE, CANONICAL_PANEL_TYPE, PRICE_LINES_TYPE];
afterEach(() => {
  resetVelaLocaleForTests();
  for (const type of nativeTypes) unregisterNativeIndicator(type);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('VelaAdapter mount', () => {
  it('registers localization and natives before awaiting readiness and keeps attribution enabled', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const ready = vi.spyOn(TestChart.prototype, 'ready').mockReturnValueOnce(pending);
    const { adapter, ws, mounted, dataset } = mount();
    let finished = false;
    const done = mounted.then(() => { finished = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(ready).toHaveBeenCalledOnce();
    expect(finished).toBe(false);
    expect(ws.options).toMatchObject({
      locale: 'zh-CN', theme: VELA_THEMES.dark, nativeBackend: 'canvas2d', live: false, persist: false,
      layout: '1', sync: { drawings: false }, volume: false, symbolMenuFromKey: true,
    });
    expect(ws.options).not.toHaveProperty('sidebar');
    expect(JSON.stringify(ws.options)).not.toMatch(/"attribution"\s*:\s*false/);
    expect(dataset.janusTheme).toBe('dark');
    expect(registeredLocales()).toContain('zh-Hans');
    for (const type of nativeTypes) expect(getNativeIndicator(type)).toMatchObject({ type, catalog: false });
    release();
    await done;
    expect(finished).toBe(true);
    await expect(adapter.mount({})).rejects.toThrow('already mounted');
  });

  it('enables crosshair sync once renderers exist and respects the saved setting on remount', async () => {
    const { adapter, ws } = await setup({ renderer: 'webgl' });
    expect(ws.options.sync?.crosshair).toBe(false);
    expect(adapter.getGridSync().crosshair).toBe(true);
    adapter.setGridSync({ crosshair: false });
    await adapter.setRendererMode('canvas');
    expect(adapter.getGridSync().crosshair).toBe(false);
  });

  it('passes an explicit disabled sidebar and supplies local icons on every provider', async () => {
    const { ws } = await setup({ sidebar: false });
    expect(ws.options.sidebar).toBe(false);
    const providers = ws.options.providers!;
    expect(Object.keys(providers).sort()).toEqual(['binance', 'binance_perp', 'okx', 'okx_perp']);
    for (const make of Object.values(providers)) {
      expect(make().resolveSymbolIcon!({ ticker: 'BTC-USDT-SWAP' })).toBe(resolveAssetIconDataUri('BTC'));
    }
  });

  it('forwards the native sidebar, keyboard setting and full symbol to the custom resolver', async () => {
    const sidebar: SidebarComposition = { top: ['panels'], bottom: ['objects', '|', 'actions'] };
    const icon = resolveVenueIconDataUri('okx');
    const resolveSymbolIcon = vi.fn((sym: { provider?: string }) => sym.provider === 'okx' ? icon : undefined);
    const { ws } = await setup({ sidebar, symbolMenuFromKey: false, resolveSymbolIcon });
    expect(ws.options.sidebar).toBe(sidebar);
    expect(ws.options.symbolMenuFromKey).toBe(false);
    for (const [provider, make] of Object.entries(ws.options.providers!)) {
      const sym = { ticker: 'BTCUSDT', provider, prefix: provider.toUpperCase() };
      expect(make().resolveSymbolIcon!(sym)).toBe(provider === 'okx' ? icon : undefined);
      expect(resolveSymbolIcon).toHaveBeenLastCalledWith(sym);
    }
  });

  it('unwinds workspace registration when chart initialization rejects', async () => {
    const before = widgetAttachments();
    vi.spyOn(TestChart.prototype, 'ready').mockRejectedValueOnce(new Error('init failed'));
    const { adapter, ws, mounted } = mount();
    await expect(mounted).rejects.toThrow('init failed');
    expect(ws.destroy).toHaveBeenCalledOnce();
    expect(widgetAttachments()).toEqual(before);
    expect(() => adapter.getChart()).toThrow('not mounted');
  });
});

describe('VelaAdapter replay', () => {
  it.each([false, true])('keeps a local rewind on a failed market switch (native change: %s)', async native => {
    const feedBridge = { getBars: vi.fn(async () => []), subscribeBars: vi.fn(() => vi.fn()) };
    const { adapter, chart, events } = await setup({ feedBridge });
    adapter.setMarks(marks);
    adapter.setCanonicalIndicators([series]);
    adapter.replayTo(150);
    await adapter.whenReady();
    const replay = adapter.getReplayState();
    expect(snapshot.meta.asOfMs).toBeNull();
    expect(replay).toMatchObject({ active: true, asOfMs: 150 });
    events.onReplayChange.mockClear();

    // A native selection may already have moved the chart before the host read failed.
    if (native) await chart.setMarket({ symbol: 'BINANCE:BTCUSDT', timeframe: '4h' });
    adapter.restorePrimaryMarket();
    await adapter.whenReady();
    expect(adapter.getReplayState()).toEqual(replay);
    expect(adapter.getCurrentSnapshot()).toBe(snapshot);
    expect(adapter.getDisplayedBars()).toEqual(snapshot.bars.slice(0, 1));
    expect(chart.lastSwitch).toEqual({ symbol, timeframe: '1h', data: [bars[0]] });
    expect(adapter.getDisplayedMarks()).toEqual(marks.slice(0, 1));
    expect(adapter.getViewportSnapshot().indicators[0]?.points).toEqual(series.points.slice(0, 1));
    expect(adapter.applyLiveBar(tick)).toBe(false);
    expect(events.onReplayChange).not.toHaveBeenCalled();
    expect(feedBridge.getBars).not.toHaveBeenCalled();
  });

  it('projects only closed bars, eligible sketches, marks and study rows without modifying the originals', async () => {
    const { adapter, chart, events } = await setup();
    expect(chart.lastSwitch).toEqual({ symbol, timeframe: '1h', data: bars });
    expect(events.onMarketChange).toHaveBeenCalledWith(snapshot.meta.market, '1h');
    const items = [sketch('private', 0, true), sketch('public', 100), sketch('future', 200)];
    adapter.setDrawings(items);
    adapter.setMarks(marks);
    adapter.setCanonicalIndicators([series]);
    adapter.setSnapshot({ ...snapshot, meta: { ...snapshot.meta, asOfMs: 200 } });
    await adapter.whenReady();
    expect(chart.lastSwitch.data).toEqual(bars.slice(0, 2));
    expect(adapter.getReplayState()).toMatchObject({ active: true, asOfMs: 200 });
    expect(adapter.getDisplayedMarks()).toEqual(marks.slice(0, 2));
    expect(adapter.getDrawings()).toEqual(items);

    adapter.replayTo(150);
    await adapter.whenReady();
    expect(chart.lastSwitch).toEqual({ symbol, timeframe: '1h', data: [bars[0]] });
    expect(adapter.getDisplayedBars()).toEqual([snapshot.bars[0]]);
    expect(chart.drawings.all().map(item => item.text?.value)).toEqual(['private', 'public']);
    expect(adapter.getDrawings()).toEqual(items.slice(0, 2));
    expect(chart.marks.set).toHaveBeenLastCalledWith([expect.objectContaining({
      time: 100, title: '<b> News', content: { text: '<b> News' },
    })]);
    expect(adapter.getViewportSnapshot()).toMatchObject({
      replay: { active: true, asOfMs: 150, snapshotVersion: version },
      visibleFromMs: 0, visibleToMs: 0, priceMin: 5, priceMax: 9,
      drawings: [items[1]], indicators: [{ ...series, points: [series.points[0]] }],
    });
    for (const caller of ['agent', 'mcp'] as const) {
      expect(adapter.updateDrawingAs('future', { text: 'edited' }, caller)).toBe(false);
      expect(adapter.removeDrawingAs('future', caller)).toBe(false);
      expect(() => adapter.updateDrawingAs('public', { anchors: items[2]!.anchors }, caller))
        .toThrowError(expect.objectContaining({ code: 'INVALID_PARAMS', statusCode: 400 }));
    }
    expect(JSON.parse(adapter.exportDrawingStore()).drawings).toEqual(items);
    expect(events.onDrawingChange).toHaveBeenCalledOnce();
    expect(adapter.applyLiveBar(tick)).toBe(false);
    expect(adapter.getCurrentSnapshot()?.bars).toEqual(snapshot.bars);
    expect(events.onReplayChange).toHaveBeenLastCalledWith(adapter.getReplayState());

    adapter.replayTo(99);
    expect(chart.lastSwitch.data).toEqual([]);
    expect(adapter.getViewportSnapshot().indicators[0]?.points).toEqual([]);
    expect(chart.marks.set).toHaveBeenLastCalledWith([]);
    adapter.exitReplay();
    await adapter.whenReady();
    expect(chart.lastSwitch.data).toEqual(bars);
    expect(chart.drawings.all()).toHaveLength(3);
    expect(adapter.getDrawings()).toEqual(items);
    expect(adapter.getDisplayedMarks()).toEqual(marks);
    expect(chart.marks.set.mock.lastCall![0].map((mark: { time: number }) => mark.time)).toEqual([100, 200, 300]);
    expect(adapter.getViewportSnapshot().indicators).toEqual([series]);
    expect(adapter.getReplayState()).toMatchObject({ active: false, asOfMs: null });
  });

  it.each([false, true])('restores the full snapshot through the right data source with offline=%s', async offline => {
    const feedBridge = { getBars: vi.fn(async () => snapshot.bars), subscribeBars: vi.fn(() => vi.fn()) };
    const { adapter, chart, ws } = await setup({ feedBridge }, offline);
    const provider = ws.options.providers!.okx_perp!();
    expect(ws.options.live).toBe(true);
    adapter.replayTo(150);
    await adapter.whenReady();
    expect(chart.lastSwitch.data).toEqual([bars[0]]);
    expect(await provider.getBars('ETH-USDT', '60', {})).toEqual([bars[0]]);
    expect(await provider.getBars('ETH-USDT', '1h', { to: 299 })).toEqual(offline ? [] : [bars[0]]);
    if (!offline) expect(feedBridge.getBars).toHaveBeenCalledWith(expect.objectContaining({ before: 150 }));
    provider.subscribe!('BTC-USDT', '1h', vi.fn())();
    expect(feedBridge.subscribeBars).not.toHaveBeenCalled();
    expect(adapter.applyLiveBar(tick)).toBe(false);
    adapter.exitReplay();
    await adapter.whenReady();
    expect(adapter.getDisplayedBars()).toEqual(snapshot.bars);
    if (offline) {
      expect(chart.lastSwitch).toEqual({ symbol, timeframe: '1h', data: bars });
      expect(feedBridge.getBars).not.toHaveBeenCalled();
    } else {
      expect(chart.lastSwitch).toEqual({ symbol, timeframe: '1h', force: true, bars: 3 });
      expect(await provider.getBars('ETH-USDT', '1h', {})).toEqual(bars);
    }
  });

  it('rechecks the replay clock when an older history request resolves after a rewind', async () => {
    let deliver!: (rows: BarSnapshot['bars']) => void;
    const pending = new Promise<BarSnapshot['bars']>(resolve => { deliver = resolve; });
    const getBars = vi.fn(() => pending);
    const { adapter, ws } = await setup({ feedBridge: { getBars } });
    const provider = ws.options.providers!.okx_perp!();
    const history = provider.getBars('ETH-USDT', '1h', { to: 299, limit: 3 });
    expect(getBars).toHaveBeenCalledWith({
      market: snapshot.meta.market, timeframe: '1h', before: 300, countBack: 3,
    });
    adapter.replayTo(150);
    deliver(snapshot.bars);
    expect(await history).toEqual([bars[0]]);
  });

  it('blanks a different market immediately and bounds its history and existing live subscription', async () => {
    let push!: (bar: BarSnapshot['bars'][number]) => void;
    const stop = vi.fn();
    const getBars = vi.fn(async () => snapshot.bars);
    const feedBridge: VelaAdapterFeedBridge = {
      getBars, subscribeBars: (_, onBar) => { push = onBar; return stop; },
    };
    const { adapter, ws } = await setup({ feedBridge });
    adapter.setGridLayout('1x2');
    const secondary = ws.cell('c2')!.chart;
    const provider = ws.options.providers!.binance!();
    const receive = vi.fn();
    const unsubscribe = provider.subscribe!('BTCUSDT', '1h', receive);
    push(snapshot.bars[2]!);
    expect(receive).toHaveBeenCalledWith(bars[2]);
    adapter.replayTo(150);
    expect(secondary.lastSwitch.data).toEqual([]);
    push(snapshot.bars[2]!);
    expect(receive).toHaveBeenCalledOnce();
    const fallback = provider.getBars('BTCUSDT', '1h', {});
    expect(getBars).toHaveBeenCalledOnce();
    expect(getBars).toHaveBeenCalledWith(expect.objectContaining({
      market: { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' }, before: 150,
    }));
    await adapter.whenReady();
    expect(await fallback).toEqual([bars[0]]);
    expect(secondary.lastSwitch.data).toEqual([bars[0]]);
    adapter.exitReplay();
    await adapter.whenReady();
    expect(secondary.lastSwitch).toMatchObject({ symbol: 'BINANCE:BTCUSDT', force: true });
    unsubscribe();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('bypasses a warm series when rewinding to zero rows and reloading a live snapshot', async () => {
    const cache = Array.from({ length: 330 }, (_, time) => ({ ...bars[0]!, time }));
    const read = vi.spyOn(sharedBarStore, 'get').mockReturnValue(cache);
    const { adapter, chart } = await setup({ feedBridge: { getBars: vi.fn() } });
    expect(read).toHaveBeenCalledWith('okx_perp|ETH-USDT|1h');
    adapter.replayTo(0);
    expect(chart.lastSwitch).toMatchObject({ data: [], bars: 332, visibleRange: 'ALL' });
    adapter.exitReplay();
    expect(chart.lastSwitch).toEqual({ symbol, timeframe: '1h', force: true, bars: 332, visibleRange: 'ALL' });
    expect(() => adapter.replayTo(-1)).toThrowError(expect.objectContaining({ code: 'INVALID_PARAMS' }));
    expect(adapter.getReplayState().active).toBe(false);
  });
});

describe('VelaAdapter live bars', () => {
  it('rejects stale, cross-market, mismatched metadata and replay ticks without advancing state', async () => {
    const { chart, adapter } = await setup();
    adapter.setCanonicalIndicators([series]);
    const wrong = { ...tick.market, symbol: 'BTC-USDT' };
    const invalid: LiveBarEvent[] = [
      { ...tick, bar: snapshot.bars[0]! },
      { ...tick, market: wrong },
      { ...tick, timeframe: '5m' },
      { ...tick, meta: { ...tick.meta, market: wrong } },
      { ...tick, meta: { ...tick.meta, timeframe: '5m' } },
      { ...tick, meta: { ...tick.meta, asOfMs: 300 } },
    ];
    for (const event of invalid) expect(adapter.applyLiveBar(event)).toBe(false);
    expect(() => adapter.applyLiveBar({ ...tick, indicators: [series] }))
      .toThrowError(expect.objectContaining({ code: 'INVALID_PARAMS' }));
    expect(chart.setMarket).toHaveBeenCalledOnce();
    expect(adapter.getCurrentSnapshot()).toEqual(snapshot);
    expect(adapter.getViewportSnapshot().indicators).toEqual([series]);
    adapter.replayTo(300);
    expect(adapter.applyLiveBar(tick)).toBe(false);
    expect(adapter.getReplayState().snapshotVersion).toBe(version);
  });

  it('does not supersede a pending native interval load with a tick from the old stream', async () => {
    const feedBridge = { getBars: vi.fn(), subscribeBars: vi.fn() };
    const { adapter, chart } = await setup({ feedBridge });
    const before = adapter.getCurrentSnapshot();
    // This is the requested state between load:start and market:changed.
    chart.market = { ...chart.market, timeframe: 'M' };
    chart.setMarket.mockClear();
    expect(adapter.applyLiveBar(tick)).toBe(false);
    expect(chart.setMarket).not.toHaveBeenCalled();
    expect(adapter.getCurrentSnapshot()).toBe(before);
    adapter.restorePrimaryMarket();
    await adapter.whenReady();
    expect(chart.market.timeframe).toBe('1h');
    expect(adapter.applyLiveBar(tick)).toBe(true);
  });

  it('advances matching primary and alias streams, snapshot version and canonical values together', async () => {
    const feedBridge = { getBars: vi.fn(), subscribeBars: vi.fn() };
    const { adapter, chart, ws } = await setup({ feedBridge });
    adapter.setCanonicalIndicators([series]);
    const provider = ws.options.providers!.okx_perp!();
    const primary = vi.fn();
    const alias = vi.fn();
    const stop = provider.subscribe!('ETH-USDT', '1h', primary);
    const stopAlias = provider.subscribe!('ETH-USDT', '60', alias);
    expect(feedBridge.subscribeBars).not.toHaveBeenCalled();
    expect(adapter.applyLiveBar({ ...tick, market: { ...tick.market, symbol: ' eth-usdt ' } })).toBe(true);
    for (const receive of [primary, alias]) expect(receive).toHaveBeenCalledWith({ ...bars[2], close: 6 });
    expect(chart.setMarket).toHaveBeenCalledOnce();
    expect(chart.addNativeIndicator).toHaveBeenCalledOnce();
    expect(adapter.getCurrentSnapshot()).toEqual({
      meta: tick.meta, bars: [...snapshot.bars.slice(0, 2), tick.bar],
    });
    expect(adapter.getViewportSnapshot()).toMatchObject({
      snapshotVersion: liveVersion, replay: { snapshotVersion: liveVersion }, indicators: tick.indicators,
    });
    expect(snapshot.bars[2]!.close).toBe(8);
    stopAlias();
    const bar = { ...tick.bar, openMs: 300, closeMs: 400 };
    expect(adapter.applyLiveBar({
      ...tick, bar, meta: { ...tick.meta, barCount: 4, toMs: 300 }, indicators: undefined,
    })).toBe(true);
    expect(primary).toHaveBeenCalledTimes(2);
    expect(alias).toHaveBeenCalledOnce();
    expect(adapter.getActiveIndicators()).toEqual([]);
    expect(adapter.getDisplayedBars()).toHaveLength(4);
    stop();
  });

  it('replaces the inline tail and trims the window on both matching charts', async () => {
    const { adapter, chart, ws } = await setup();
    adapter.setGridLayout('1x2');
    const secondary = ws.cells()[1]!.chart;
    await secondary.setMarket({ symbol, timeframe: '60' });
    expect(adapter.applyLiveBar(tick)).toBe(true);
    expect(chart.lastSwitch.data).toEqual([bars[0], bars[1], { ...bars[2], close: 6 }]);
    const bar = { ...tick.bar, openMs: 300, closeMs: 400 };
    expect(adapter.applyLiveBar({ ...tick, bar, meta: { ...tick.meta, fromMs: 100, toMs: 300 } })).toBe(true);
    await adapter.whenReady();
    expect(chart.lastSwitch.data?.map(row => row.time)).toEqual([100, 200, 300]);
    expect(secondary.lastSwitch.data).toEqual(chart.lastSwitch.data);
    expect(adapter.getCurrentSnapshot()?.bars.map(row => row.openMs)).toEqual([100, 200, 300]);
  });
});

describe('VelaAdapter grid', () => {
  it('maps layout aliases both ways and keeps snapshot ownership on the primary when focus changes', async () => {
    const onChartCreated = vi.fn();
    const { adapter, ws, chart } = await setup({ onChartCreated });
    for (const [alias, native, count] of [
      ['1x1', '1', 1], ['1x2', '2h', 2], ['2x1', '2v', 2], ['2x2', '4', 4],
      ['3x2', 'g3x2', 6], ['3x3', 'g3x3', 9],
    ] as const) {
      adapter.setGridLayout(alias);
      expect(ws.layout.id).toBe(native);
      expect(ws.cells()).toHaveLength(count);
      expect(adapter.getGridLayout()).toBe(alias);
    }
    expect(onChartCreated).toHaveBeenCalledTimes(9);
    ws.setActiveCell('c2');
    expect(ws.chart).not.toBe(chart);
    expect(adapter.getChart()).toBe(chart);
    adapter.setGridLayout('1x1');
    expect(ws.chart).toBe(chart);
    ws.setLayout('2h');
    expect(adapter.getGridLayout()).toBe('1x2');
    await adapter.whenReady();
  });

  it('keeps the primary when the native picker shrinks a grid with another cell focused', async () => {
    const { adapter, ws, chart } = await setup();
    for (let rows = 1; rows <= 4; rows++) {
      for (let cols = 1; cols <= 4; cols++) {
        const def = layoutForGrid(rows, cols);
        ws.setLayout(def.id);
        expect(adapter.getGridLayout()).toBe(rows + 'x' + cols);
        expect(ws.cells()).toHaveLength(rows * cols);
      }
    }
    ws.setActiveCell('c2');
    ws.setLayout('1');
    expect(ws.chart).toBe(chart);
    expect(adapter.getChart()).toBe(chart);
    ws.sync.set('style', true);
    expect(adapter.getGridSync().style).toBe(true);
  });

  it('registers named asymmetric layouts without changing ownership of the primary', async () => {
    const { adapter, ws, chart } = await setup();
    for (const id of ['left-2', 'left-3', 'right-2', 'top-2', 'top-3', 'bottom-2'] as const) {
      adapter.setGridLayout(id);
      expect(adapter.getGridLayout()).toBe(id);
      const areas = ws.layout.areas!.join(' ').split(' ');
      expect(areas.filter(x => x === 'a')).toHaveLength(Number(id.at(-1)));
      expect(new Set(areas)).toEqual(new Set(ws.layout.cells.map(c => c.area)));
      expect(ws.cells()).toHaveLength(Number(id.at(-1)) + 1);
      expect(adapter.getChart()).toBe(chart);
    }
  });

  it('unmounts live comparisons across cells and blocks picker, undo and late callbacks in replay', async () => {
    const feedBridge = { getBars: vi.fn().mockResolvedValue([]) };
    const { adapter, ws, chart } = await setup({ feedBridge });
    expect(ws.options.topbar).toMatchObject({ left: expect.arrayContaining(['compare']) });
    adapter.setGridLayout('1x2');
    const secondary = ws.cell('c2')!;
    const study = chart.addNativeIndicator('rsi');
    ws.active.addCompare('BINANCE:SOLUSDT', 'new-pane');
    secondary.addCompare('BINANCE:BTCUSDT', 'new-scale');
    expect(adapter.gridSettings().cells.map(c => c.comparisons[0]?.scale)).toEqual(['new-pane', 'new-scale']);
    adapter.replayTo(150);
    ws.active.addCompare('BINANCE:SOLUSDT');
    const late = secondary.chart.addNativeIndicator('compare');
    secondary.chart.emit('indicator:added', { id: late.id });
    expect(chart.indicators()).toContain(study);
    expect(adapter.gridSettings().cells.every(c => !c.comparisons.length)).toBe(true);
    adapter.exitReplay();
    adapter.setGridLayout('1x1');
    secondary.addCompare('BINANCE:SOLUSDT');
    expect(secondary.chart.indicators()).toHaveLength(0);
    adapter.setStreamConnectionState('disconnected');
    ws.active.addCompare('BINANCE:SOLUSDT');
    expect(adapter.gridSettings().cells[0]!.comparisons).toHaveLength(0);
  });

  it('round-trips slot order, focus, secondary studies and style, without copying private drawings', async () => {
    const feedBridge = { getBars: vi.fn().mockResolvedValue([]) };
    const { adapter, ws, chart } = await setup({ feedBridge });
    adapter.setGridLayout('left-2');
    const secondary = ws.cell('c2')!;
    await secondary.chart.setMarket({ symbol: 'BINANCE:SOLUSDT', timeframe: '15' });
    secondary.setPriceStyle('line');
    secondary.chart.addNativeIndicator('rsi', { inputs: { period: 15 } }).setVisible(false);
    secondary.addCompare('BINANCE:BTCUSDT');
    ws.swapCells('c1', 'c2');
    ws.setActiveCell('c2');
    adapter.setDrawings([sketch('private-annotation', 50, true)]);
    const grid = adapter.gridSettings();
    expect(grid.primary).toBe(1);
    expect(grid.active).toBe(0);
    expect(JSON.stringify(grid)).not.toContain('private-annotation');
    ws.swapCells('c1', 'c2');
    ws.setActiveCell('c1');
    await secondary.chart.setMarket({ symbol: 'BINANCE:ETHUSDT', timeframe: '60' });
    secondary.setPriceStyle('bars');
    adapter.restoreGridCells(grid, new Set(['rsi']), adapter.getGridSync());
    await adapter.whenReady();
    expect(adapter.getChart()).toBe(chart);
    expect(ws.active).toBe(secondary);
    expect(adapter.gridSettings()).toEqual(grid);
    expect(adapter.getDrawings()[0]?.meta.private).toBe(true);
    adapter.replayTo(100);
    adapter.restoreGridCells(grid, new Set(['rsi']), adapter.getGridSync());
    await adapter.whenReady();
    expect(adapter.getReplayState().asOfMs).toBe(100);
    expect(secondary.chart.lastSwitch.data).toEqual([]);
    expect(adapter.gridSettings().cells[0]!.comparisons).toHaveLength(0);
  });

  it('keeps native drawing sync off for adapter, toolbar and restored workspace state', async () => {
    const { adapter, ws } = await setup();
    adapter.setGridLayout('1x2');
    ws.nativeSet.mockClear();
    adapter.setGridSync({ drawings: true, crosshair: false, symbol: true, interval: true, time: true });
    expect(ws.nativeSet).toHaveBeenCalledWith('drawings', false);
    expect(ws.sync.get('drawings')).toBe(false);
    expect(adapter.getGridSync()).toEqual({
      drawings: true, crosshair: false, symbol: true, interval: true, time: true, style: false,
    });
    ws.sync.set('drawings', true);
    expect(adapter.getGridSync().drawings).toBe(false);
    ws.sync.set('drawings', true);
    expect(adapter.getGridSync().drawings).toBe(true);
    adapter.setGridSync({ drawings: true });
    expect(ws.nativeSet.mock.calls.filter(([kind]) => kind === 'drawings')).toEqual([
      ['drawings', false], ['drawings', false], ['drawings', false], ['drawings', false],
    ]);
    ws.applyState({ version: 1, layout: '2h', charts: [], sync: { drawings: true, viewport: true } });
    expect(ws.restoreState).toHaveBeenCalledWith(expect.objectContaining({
      sync: { drawings: false, viewport: true },
    }));
  });

  function reviewItem(id: string, asOfMs: number) {
    const item = sketch(id, 10);
    Object.assign(item.meta, { author: 'agent', tag: 'review:turn', untrustedText: true, asOfMs });
    return item;
  }

  it('scopes secondary reviews to the cell, canonical market, timeframe and knowledge cutoff', async () => {
    const { adapter, ws, chart } = await setup();
    adapter.setGridLayout('2x2');
    ws.setActiveCell('c2');
    const second = ws.chart;
    const local = drawingIrToSerialized(sketch('mine', 0), 'own');
    second.drawings.fromJSON({ version: 1, drawings: [local] });
    adapter.addSecondaryDrawing(reviewItem('future', 250));
    expect(second.drawings.all().map(d => d.text?.value)).toEqual(['mine', 'future']);
    expect(chart.drawings.all()).toEqual([]);
    ws.setActiveCell('c3');
    expect(adapter.getSecondaryDrawings()).toEqual([]);
    ws.setActiveCell('c2');
    await second.setMarket({ symbol: 'BINANCE:ETHUSDT' });
    expect(second.drawings.all()).toEqual([local]);
    expect(adapter.getSecondaryDrawings().map(d => d.text)).toEqual(['mine']);
    // Reuse the same native ID and creation time on a different symbol.
    adapter.addSecondaryDrawing(reviewItem('other', 100));
    await second.setMarket({ symbol: 'BINANCE:BTCUSDT', timeframe: '5' });
    expect(second.drawings.all()).toEqual([local]);
    await second.setMarket({ timeframe: '60' });
    expect(second.drawings.all().map(d => d.text?.value)).toEqual(['mine', 'future']);
    adapter.replayTo(200);
    expect(second.drawings.all()).toEqual([local]);
    expect(adapter.getSecondaryDrawings().map(d => d.text)).toEqual(['mine']);
    adapter.replayTo(250);
    expect(second.drawings.all().map(d => d.text?.value)).toEqual(['mine', 'future']);
    adapter.exitReplay();
    await second.setMarket({ symbol: 'BINANCE:ETHUSDT' });
    expect(second.drawings.all().map(d => d.text?.value)).toEqual(['mine', 'other']);
  });

  it('preserves provenance, visibility and group removal after a renderer remount', async () => {
    const { adapter, ws } = await setup({
      onChartCreated(chart, id) {
        // The SDK starts a feed while createWorkspace is still wiring its cells.
        if (id === 'c2') (chart as unknown as TestChart).emit('load:start', {
          symbol: 'BINANCE:BTCUSDT', timeframe: '1h', firstLoad: true,
        });
      },
    });
    adapter.setGridLayout('1x2');
    ws.setActiveCell('c2');
    const first = adapter.addSecondaryDrawing(reviewItem('line', 200));
    adapter.addSecondaryDrawing(reviewItem('note', 200));
    ws.chart.drawings.all()[0]!.visible = false;
    expect(adapter.getSecondaryDrawings()[0]).toMatchObject({
      id: first, visible: false, meta: { author: 'agent', tag: 'review:turn', untrustedText: true, asOfMs: 200 },
    });
    await adapter.setRendererMode('webgl');
    const chart = adapter.getWorkspace().active.chart;
    expect(chart).not.toBe(ws.chart);
    const group = adapter.getSecondaryDrawings().filter(d => d.meta.tag === 'review:turn');
    expect(group.map(d => d.visible)).toEqual([false, true]);
    for (const d of group) chart.drawings.remove(d.id);
    adapter.replayTo(100);
    adapter.exitReplay();
    expect(adapter.getSecondaryDrawings()).toEqual([]);
    expect(chart.drawings.all()).toEqual([]);
  });

  it('keeps the analysis cutoff and untrusted label when converting a secondary layer to an owner drawing', async () => {
    const { adapter, ws } = await setup();
    adapter.setGridLayout('1x2');
    ws.setActiveCell('c2');
    const id = adapter.addSecondaryDrawing(reviewItem('line', 200));
    adapter.adoptSecondaryDrawing(id);
    expect(adapter.getSecondaryDrawings()[0]!.meta).toMatchObject({ author: 'owner', untrustedText: true, asOfMs: 200 });
    expect(adapter.getSecondaryDrawings()[0]!.meta.tag).toBeUndefined();
    adapter.replayTo(100);
    expect(ws.chart.drawings.all()).toEqual([]);
    adapter.exitReplay();
    expect(adapter.getSecondaryDrawings()[0]!.meta.author).toBe('owner');
  });

  it('retracts linked copies and parks local reviews before the new symbol finishes loading', async () => {
    const { adapter, ws } = await setup();
    adapter.setGridLayout('1x2');
    ws.setActiveCell('c2');
    const chart = ws.chart;
    await chart.setMarket({ symbol, timeframe: '60' });
    adapter.setDrawings([sketch('public', 0)]);
    adapter.setGridSync({ drawings: true });
    adapter.addSecondaryDrawing(reviewItem('accepted', 100));
    expect(chart.drawings.all()).toHaveLength(2);
    chart.market = { ...chart.market, symbol: 'BINANCE:ETHUSDT' };
    chart.emit('load:start', { symbol: chart.market.symbol, timeframe: '60', firstLoad: false });
    expect(chart.drawings.all()).toHaveLength(0);
    await chart.setMarket({ symbol, timeframe: '60' });
    expect(chart.drawings.all().map(d => d.text?.value).sort()).toEqual(['accepted', 'public']);
    expect(adapter.getSecondaryDrawings()[0]?.meta.author).toBe('agent');
  });

  it('keeps reviews, pane coordinates and replay annotations out of other intervals even when linked', async () => {
    const { adapter, ws } = await setup();
    adapter.setGridLayout('2x2');
    const other = ws.cell('c2')!.chart;
    await other.setMarket({ symbol, timeframe: '5' });
    const review = sketch('review', 0);
    review.meta.author = 'agent';
    review.meta.tag = 'review:3';
    const replay = sketch('replay', 0);
    replay.meta.asOfMs = 1;
    adapter.setDrawings([review, replay, { ...sketch('pane', 0), paneId: 'rsi' }, sketch('shared', 0)]);
    adapter.setGridSync({ drawings: true });
    expect(other.drawings.all().map(d => d.text?.value)).toEqual(['shared']);
    await other.setMarket({ symbol, timeframe: '60' });
    expect(other.drawings.all().map(d => d.text?.value)).toEqual(['review', 'replay', 'pane', 'shared']);
    await adapter.whenReady();
  });

  it('mirrors locked public copies only to the same market and immediately retracts private or future copies', async () => {
    const { adapter, chart, ws } = await setup();
    adapter.setGridLayout('2x2');
    const same = ws.cell('c2')!.chart;
    const other = ws.cell('c3')!.chart;
    await same.setMarket({ symbol, timeframe: '5' });
    await other.setMarket({ symbol: 'OKX:ETH-USDT' });
    const local = drawingIrToSerialized(sketch('local', 0), 'own');
    same.drawings.fromJSON({ version: 1, drawings: [local] });
    adapter.setDrawings([sketch('public', 50), sketch('secret', 0, true), sketch('later', 200)]);
    expect(same.drawings.all()).toEqual([local]);
    adapter.setGridSync({ drawings: true });
    const [first, , later] = chart.drawings.all();
    const copy = (item: SerializedDrawing) => ({ ...item, id: 'janus-public:' + item.id, locked: true });
    expect(same.drawings.all()).toEqual([local, copy(first!), copy(later!)]);
    expect(other.drawings.all()).toEqual([]);
    expect(ws.cell('c4')!.chart.drawings.all()).toEqual([]);
    expect(adapter.updateDrawing('public', { meta: { private: true } })).toBe(true);
    expect(same.drawings.all()).toEqual([local, copy(later!)]);
    adapter.replayTo(150);
    expect(same.drawings.all()).toEqual([local]);
    adapter.updateDrawing('public', { meta: { private: false } });
    expect(same.drawings.all()).toEqual([local, copy(first!)]);
    await same.setMarket({ symbol: 'OKX_PERP:BTC-USDT' });
    expect(same.drawings.all()).toEqual([local]);
    await same.setMarket({ symbol });
    expect(same.drawings.all()).toEqual([local, copy(first!)]);
    adapter.setGridSync({ drawings: false });
    expect(same.drawings.all()).toEqual([local]);
    expect(chart.drawings.all()).toHaveLength(2);
    await adapter.whenReady();
  });
});

describe('VelaAdapter screenshots', () => {
  it('captures PNG at native DPR and masks private drawings in a rescaled public WebP', async () => {
    const { adapter, chart } = await setup();
    adapter.setDrawings([sketch('public', 0), sketch('secret', 0, true)]);
    const secret = chart.drawings.all()[1]!;
    const capture = vi.spyOn(VelaDrawingSync.prototype, 'publicCapture');
    const drawImage = vi.fn();
    const out = {
      width: 0, height: 0, getContext: vi.fn(() => ({ drawImage })),
      toDataURL: vi.fn(() => 'data:image/webp;base64,AA=='),
    };
    const createElement = vi.fn(() => out);
    const canvas = {
      width: 800, height: 400, ownerDocument: { createElement },
      toDataURL: vi.fn(() => 'data:image/png;base64,AA=='),
    } as unknown as HTMLCanvasElement;
    chart.renderer.screenshotCanvas.mockReturnValue(canvas);
    await expect(adapter.captureImage()).resolves.toBe('data:image/png;base64,AA==');
    expect(canvas.toDataURL).toHaveBeenCalledWith('image/png');
    expect(createElement).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(chart.drawings.setExternalDrag).not.toHaveBeenCalled();

    chart.renderer.screenshotCanvas.mockImplementationOnce(() => {
      expect(chart.drawings.setExternalDrag).toHaveBeenLastCalledWith([{ ...secret, visible: false }]);
      return canvas;
    });
    await expect(adapter.captureImage('webp', 3, true)).resolves.toBe('data:image/webp;base64,AA==');
    expect(capture).toHaveBeenCalledOnce();
    expect(chart.drawings.setExternalDrag).toHaveBeenLastCalledWith(null);
    expect(createElement).toHaveBeenCalledWith('canvas');
    expect(out).toMatchObject({ width: 1200, height: 600 });
    expect(out.getContext).toHaveBeenCalledWith('2d');
    expect(drawImage).toHaveBeenCalledWith(canvas, 0, 0, 1200, 600);
    expect(out.toDataURL).toHaveBeenCalledWith('image/webp');
  });

  it('reports a null screenshot and releases the privacy mask', async () => {
    const { adapter, chart } = await setup();
    adapter.setDrawings([sketch('secret', 0, true)]);
    chart.renderer.screenshotCanvas.mockReturnValueOnce(null);
    await expect(adapter.captureImage('png', 2, true)).rejects.toThrow('screenshotCanvas() returned null');
    expect(chart.drawings.setExternalDrag).toHaveBeenLastCalledWith(null);
  });
});

describe('VelaAdapter host integration', () => {
  class PanelElement {
    parentElement: PanelElement | null = null;
    appendChild(child: PanelElement) { child.parentElement = this; }
    remove() { this.parentElement = null; }
  }

  function createEngine(): ScriptingEngine {
    return {
      language: 'host', capabilities: { streaming: false, visibleRange: false, inputs: false },
      prepare: vi.fn(), execute: vi.fn(),
    };
  }

  function attachWidget(ws: TestWorkspace) {
    let openId: string | null = null;
    const listeners = new Set<() => void>();
    const change = () => listeners.forEach(fn => fn());
    const off = vi.fn((fn: () => void) => { listeners.delete(fn); });
    const togglePanel = vi.fn((key: string, open: boolean) => {
      openId = open ? key : null;
      change();
    });
    const context = {
      host: ws.root, togglePanel,
      panels: {
        openId: () => openId,
        onDidChange(fn: () => void) { listeners.add(fn); return () => off(fn); },
      },
    } as unknown as WidgetContext;
    const attachment = widgetAttachments().find(item => item.id.startsWith('janus.adapter.'))!;
    const detach = attachment.mount(context);
    return { context, togglePanel, change, off, detach };
  }

  // The real workspace owns the handles returned by the registered descriptors.
  function mountDock(ws: TestWorkspace) {
    const widget = attachWidget(ws);
    const handles = sidePanels().map(panel => panel.mount(
      widget.context, new PanelElement() as unknown as HTMLElement, {} as SidePanelHeader,
    ));
    ws.destroy.mockImplementation(() => {
      widget.detach();
      for (const handle of handles) handle?.destroy?.();
    });
    return widget;
  }

  it('mounts and toggles a panel in its own workspace and unregisters it once', async () => {
    vi.stubGlobal('HTMLElement', PanelElement);
    const { adapter, ws } = await setup();
    const id = 'janus-test-panel';
    const element = new PanelElement();
    const onShow = vi.fn();
    const onHide = vi.fn();
    const unmount = adapter.mountExternalPanel({ id, label: 'Notes', element, onShow, onHide });
    expect(ws.refreshActions).toHaveBeenCalledOnce();
    const descriptor = sidePanels().find(panel => panel.id === id)!;
    expect(descriptor).toMatchObject({ title: 'Notes', icon: 'style-line' });
    expect(descriptor).not.toHaveProperty('width');
    expect(adapter.getWidgetContext()).toBeUndefined();
    const { context, togglePanel, change, off, detach } = attachWidget(ws);
    expect(adapter.getWidgetContext()).toBe(context);
    const body = new PanelElement() as unknown as HTMLElement;
    const header = {} as SidePanelHeader;
    descriptor.mount({ ...context, host: {} as HTMLElement }, body, header);
    expect(element.parentElement).toBeNull();
    const handle = descriptor.mount(context, body, header);
    expect(element.parentElement).toBe(body);
    adapter.openExternalPanel(id);
    expect(togglePanel).toHaveBeenCalledWith(id, true);
    change();
    expect(onShow).toHaveBeenCalledOnce();
    adapter.openExternalPanel(id, false);
    expect(togglePanel).toHaveBeenCalledWith(id, false);
    expect(onHide).toHaveBeenCalledOnce();
    adapter.openExternalPanel(id);
    handle?.destroy?.();
    expect(off).toHaveBeenCalledOnce();
    expect(element.parentElement).toBeNull();
    expect(onHide).toHaveBeenCalledTimes(2);
    detach();
    expect(adapter.getWidgetContext()).toBeUndefined();
    unmount();
    unmount();
    expect(sidePanels()).not.toContain(descriptor);
    expect(ws.refreshActions).toHaveBeenCalledTimes(2);
  });

  it('rebuilds both panels with their metadata and reopens only the active one after a renderer change', async () => {
    vi.stubGlobal('HTMLElement', PanelElement);
    const before = sidePanels();
    const { adapter, ws } = await setup({ renderer: 'webgl', sidebar: true, symbolMenuFromKey: false });
    adapter.setGridLayout('1x2');
    ws.setActiveCell('c2');
    await adapter.whenReady();
    const notes = new PanelElement();
    const watch = new PanelElement();
    const onShow = vi.fn(() => adapter.getWorkspace().active.id);
    const onHide = vi.fn();
    const metadata = { icon: 'objects', order: 0, width: 340, minWidth: 240, maxWidth: 480, resizable: true };
    const unmount = adapter.mountSidePanel({
      id: 'notes', label: 'Notes', element: notes, onShow, onHide, ...metadata,
    });
    adapter.mountSidePanel({ id: 'watch', label: 'Watch', element: watch, resizable: false });
    const original = sidePanels().find(panel => panel.id === 'notes');
    expect(original).toMatchObject({ title: 'Notes', ...metadata });
    const first = mountDock(ws);
    const firstBody = notes.parentElement;
    expect(firstBody).not.toBeNull();
    expect(watch.parentElement).not.toBeNull();
    adapter.openExternalPanel('notes');
    expect(onShow).toHaveBeenCalledOnce();

    const switching = adapter.setRendererMode('canvas');
    const next = adapter.getWorkspace() as unknown as TestWorkspace;
    expect(next).not.toBe(ws);
    expect(next.options).toMatchObject({ nativeBackend: 'canvas2d', sidebar: true, symbolMenuFromKey: false });
    expect(next.refreshActions).toHaveBeenCalledOnce();
    expect(ws.destroy).toHaveBeenCalledOnce();
    expect(first.off).toHaveBeenCalledTimes(2);
    expect(notes.parentElement).toBeNull();
    expect(watch.parentElement).toBeNull();
    expect(onHide).toHaveBeenCalledOnce();
    expect(sidePanels()).not.toContain(original);
    expect(sidePanels()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'notes', title: 'Notes', ...metadata }),
      expect.objectContaining({ id: 'watch', title: 'Watch', resizable: false }),
    ]));

    const second = mountDock(next);
    await expect(switching).resolves.toBe('canvas');
    expect(adapter.getWidgetContext()).toBe(second.context);
    expect(second.togglePanel.mock.calls).toEqual([['notes', true]]);
    expect(notes.parentElement).not.toBeNull();
    expect(notes.parentElement).not.toBe(firstBody);
    expect(watch.parentElement).not.toBeNull();
    expect(onShow).toHaveBeenCalledTimes(2);
    expect(onShow).toHaveLastReturnedWith('c2');
    adapter.destroy();
    adapter.destroy();
    unmount();
    expect(adapter.getWidgetContext()).toBeUndefined();
    expect(notes.parentElement).toBeNull();
    expect(watch.parentElement).toBeNull();
    expect(second.off).toHaveBeenCalledTimes(2);
    expect(onHide).toHaveBeenCalledTimes(2);
    expect(sidePanels()).toEqual(before);
  });

  it('retains hidden native indicators and their inputs across renderer switches', async () => {
    const { adapter, chart } = await setup({ renderer: 'webgl' });
    chart.addNativeIndicator('rsi', { inputs: { length: 21 } }).setVisible(false);
    await adapter.setRendererMode('canvas');
    const restored = adapter.getChart().indicators().find(h => h.nativeType === 'rsi');
    expect(restored?.visible).toBe(false);
    expect(restored?.inputValues()).toEqual({ length: 21 });
  });

  it('reports playback only for an active bounded replay', async () => {
    const { adapter } = await setup();
    adapter.setPlaybackStatus(true, 2);
    expect(adapter.getReplayState().playing).toBe(false);
    adapter.replayTo(150);
    adapter.setPlaybackStatus(true, 2);
    expect(adapter.getViewportSnapshot().replay).toMatchObject({ playing: true, speed: 2, asOfMs: 150 });
    adapter.exitReplay();
    expect(adapter.getReplayState().playing).toBe(false);
  });

  it('reopens a native plugin panel without taking ownership of its registration', async () => {
    const panel: SidePanelDescriptor = { id: 'native-test', title: 'Native', icon: 'objects', mount: vi.fn() };
    onTestFinished(registerSidePanel(panel));
    const { adapter, ws } = await setup({ renderer: 'webgl' });
    mountDock(ws);
    adapter.openExternalPanel(panel.id);
    const switching = adapter.setRendererMode('canvas');
    const next = mountDock(adapter.getWorkspace() as unknown as TestWorkspace);
    await switching;
    expect(next.context.panels.openId()).toBe(panel.id);
    adapter.destroy();
    expect(sidePanels()).toContain(panel);
  });

  it('installs a separate engine on each existing and newly created cell', async () => {
    const { adapter, ws } = await setup();
    adapter.setGridLayout('1x2');
    const factory = vi.fn(createEngine);
    adapter.registerScriptingEngine('host', factory);
    expect(factory).toHaveBeenCalledTimes(2);
    adapter.setGridLayout('2x2');
    expect(factory).toHaveBeenCalledTimes(4);
    const engines = ws.cells().map(({ chart }) => {
      expect(chart.registerEngine).toHaveBeenCalledOnce();
      expect(chart.registerEngine).toHaveBeenCalledWith('host', expect.objectContaining({ language: 'host' }));
      return chart.registerEngine.mock.calls[0]![1];
    });
    expect(new Set(engines).size).toBe(4);
    await adapter.whenReady();
  });

  it('reflects preset changes and forwards native viewport and market selections only once', async () => {
    const onUserMarketSelect = vi.fn();
    const { adapter, chart, dataset, events, ws } = await setup({ onUserMarketSelect });
    expect(onUserMarketSelect).not.toHaveBeenCalled();
    adapter.setThemePreset('light');
    expect(ws.setTheme).toHaveBeenCalledWith(VELA_THEMES.light);
    expect(adapter.getThemePreset()).toBe('light');
    expect(dataset.janusTheme).toBe('light');
    chart.emit('theme:changed', VELA_THEMES.midnight.chart);
    expect(adapter.getThemePreset()).toBe('midnight');
    expect(dataset.janusTheme).toBe('dark');
    chart.emit('viewport:changed', { from: 100, to: 200 });
    expect(events.onViewportChange).toHaveBeenCalledWith({ visibleFromMs: 100, visibleToMs: 200 });
    await chart.setMarket({ symbol: 'BINANCE:BTCUSDT', timeframe: '5' });
    expect(onUserMarketSelect.mock.calls).toEqual([[{ venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' }, '5m']]);
  });

  it('destroys the workspace once, releases contributions and drawing listeners, and remounts cleanly', async () => {
    vi.stubGlobal('HTMLElement', PanelElement);
    const attachments = widgetAttachments();
    const panels = sidePanels();
    const { adapter, ws, chart } = await setup();
    adapter.mountExternalPanel({ id: 'janus-cleanup', label: 'Cleanup', element: new PanelElement() });
    adapter.registerScriptingEngine('host', createEngine);
    adapter.setThemePreset('graphite');
    adapter.setCanonicalIndicators([series]);
    adapter.setMarks(marks);
    adapter.setPriceLines([{ id: 'stop', price: 5, label: 'Stop', role: 'stop_loss', untrustedText: true }]);
    adapter.setGridLayout('1x2');
    adapter.setGridSync({ drawings: true });
    adapter.setStreamConnectionState('connected');
    adapter.replayTo(150);
    await adapter.whenReady();
    expect(chart.hasListeners('drawing:history')).toBe(true);
    expect(widgetAttachments()).toHaveLength(attachments.length + 1);
    expect(sidePanels()).toHaveLength(panels.length + 1);
    adapter.destroy();
    adapter.destroy();
    expect(ws.destroy).toHaveBeenCalledOnce();
    expect(widgetAttachments()).toEqual(attachments);
    expect(sidePanels()).toEqual(panels);
    for (const name of ['drawing:created', 'drawing:edited', 'drawing:removed', 'drawing:replaced', 'drawing:history']) {
      expect(chart.hasListeners(name)).toBe(false);
    }
    expect(() => adapter.getWorkspace()).toThrow('not mounted');
    expect(adapter.getCurrentSnapshot()).toBeNull();
    expect(adapter.getDisplayedBars()).toEqual([]);
    expect(adapter.getReplayState()).toMatchObject({ active: false, asOfMs: null, snapshotVersion: null });
    expect(adapter.getMarks()).toEqual([]);
    expect(adapter.getPriceLines()).toEqual([]);
    expect(adapter.getStreamConnectionState()).toBeUndefined();
    expect(adapter.getGridLayout()).toBe('1x1');
    expect(adapter.getThemePreset()).toBe('dark');
    await adapter.mount(ws.root.parentElement);
    const next = adapter.getWorkspace() as unknown as TestWorkspace;
    expect(next.options.engines).toEqual({});
    expect(adapter.getGridSync().drawings).toBe(false);
    expect(adapter.getActiveIndicators()).toEqual([]);
    expect(adapter.getDrawings()).toEqual([]);
  });
});
