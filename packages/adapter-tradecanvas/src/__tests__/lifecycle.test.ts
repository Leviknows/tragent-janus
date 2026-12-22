import { describe, expect, it, vi } from 'vitest';
import type { ChartMark, OHLCBar, DrawingState, FeedSubscriber } from '@tradecanvas/chart';
import type { ChartWidgetGridOptions, ChartWidgetOptions, GridLayout, WidgetGridSync, WidgetUIPreset } from '@tradecanvas/chart/widget';
import type { BarSnapshot, DrawingIR, IndicatorSeries, LiveBarEvent } from '@tragent-janus/protocol';
import { STRUCTURE_OVERLAY_IDS, TradeCanvasAdapter, type TradeCanvasAdapterOptions } from '../TradeCanvasAdapter.js';

// The SDK requires an actual DOM to mount. Simulate only its public events and data boundaries.
class TestWidget {
  data: OHLCBar[] = [];
  marks: ChartMark[] = [];
  drawings: DrawingState[] = [];
  listeners = new Map<string, (event: { payload: unknown }) => void>();
  plugins = { register: vi.fn(), unregister: vi.fn() };
  requestRender = vi.fn();
  indicators = new Map<string, string>();
  addIndicator(id: string) { this.indicators.set(id, id); return id; }
  replaceIndicator = vi.fn();
  removeIndicator(id: string) { this.indicators.delete(id); }
  removeIndicators(ids: string[]) { ids.forEach(id => this.removeIndicator(id)); }
  getActiveIndicators() { return Array.from(this.indicators, ([instanceId, id]) => ({ id, instanceId })); }
  getCompareValues() { return []; }
  getRequiredSymbols() { return []; }
  getRequiredIntervals() { return []; }
  getOpenPanel() { return null; }
  screenshotDataURL = vi.fn<() => string | null>(() => 'data:image/png;base64,AA==');
  destroy = vi.fn();
  remove = vi.fn();
  addDockPage = vi.fn(() => ({ remove: this.remove }));
  constructor(_host: unknown, public options: ChartWidgetOptions) {}
  on(name: string, fn: (event: { payload: unknown }) => void) { this.listeners.set(name, fn); }
  emit(name: string, payload: unknown) { this.listeners.get(name)?.({ payload }); }
  getChart() { return this; }
  getSymbol() { return this.options.symbol; }
  getTimeframe() { return this.options.timeframe; }
  setSymbol(symbol: string) { this.options.symbol = symbol; this.options.onSymbolChange?.(symbol); }
  setTimeframe(tf: '1h' | '5m') { this.options.timeframe = tf; this.options.onTimeframeChange?.(tf); }
  setData(bars: OHLCBar[]) { this.data = bars; }
  updateLastBar = vi.fn((bar: OHLCBar) => {
    if (this.data.at(-1)?.time === bar.time) this.data.pop();
    this.data.push(bar);
  });
  getData() { return this.data; }
  setMarks(marks: ChartMark[]) { this.marks = marks; }
  getVisibleTimeRange() { return null; }
  getUndoRedoState() { return { canRedo: false, canUndo: false }; }
  setDrawings(items: DrawingState[]) { this.drawings = items; }
  getDrawings() { return this.drawings; }
}

class TestGrid {
  widgets: TestWidget[] = [];
  constructor(public host: unknown, public options: ChartWidgetGridOptions) {
    this.setLayout(options.layout!);
  }
  getWidget(index: number) { return this.widgets[index]; }
  getWidgets() { return this.widgets; }
  getLayout() { return this.options.layout; }
  setLayout(layout: GridLayout) {
    this.options.layout = layout;
    const count = layout === '1x1' ? 1 : layout === '3x3' ? 9 : 2;
    while (this.widgets.length < count) {
      const index = this.widgets.length;
      const widget = new TestWidget(this.host, { ...this.options.cells![index] });
      this.widgets.push(widget);
      this.options.onChartAdd?.(widget as never, index);
    }
  }
  setFeatures = vi.fn();
  setSync(state: Partial<WidgetGridSync>) { Object.assign(this.options.sync!, state); }
  getSync() { return this.options.sync; }
  setUI(ui: WidgetUIPreset) { this.options.widget!.ui = ui; }
  getUI() { return { preset: this.options.widget?.ui }; }
  destroy() { this.widgets.forEach(widget => widget.destroy()); }
}

vi.mock('@tradecanvas/chart/widget', () => ({
  registerWidgetLocale: vi.fn(),
  get ChartWidgetGrid() { return TestGrid; },
}));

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
const series: IndicatorSeries = {
  snapshotVersion: version,
  spec: { id: 'ema', kind: 'ema', params: { period: 20 }, source: 'canonical', pane: 'overlay' },
  points: snapshot.bars.map(b => ({ openMs: b.openMs, values: { ema: b.openMs + 8 } })),
};

async function setup(options: TradeCanvasAdapterOptions = {}) {
  const adapter = new TradeCanvasAdapter({ renderer: 'canvas', ...options });
  const events = { onViewportChange: vi.fn(), onDrawingChange: vi.fn() };
  await adapter.mount({}, events);
  const widget = adapter.getWidget() as unknown as TestWidget;
  adapter.setSnapshot(snapshot);
  return { adapter, widget, events };
}

describe('TradeCanvasAdapter', () => {
  it('hard-cuts bars, feed, study points, drawings and events, then restores all masters', async () => {
    const { adapter, widget } = await setup();
    expect(widget.options).toMatchObject({
      locale: 'zh-CN', theme: 'dark', trading: false, feed: { pagesBack: false },
      chartOptions: { renderer: 'canvas', numberLocale: 'zh-CN' },
    });
    adapter.setCanonicalIndicators([series]);
    adapter.setMarks(snapshot.bars.map(({ closeMs }, i) => ({
      id: String(i), timeMs: closeMs, title: '<b>', label: 'X', group: 'A',
      kind: i ? 'news' : 'signal', untrustedText: true,
    })));
    const items: DrawingIR[] = snapshot.bars.map(({ openMs }, i) => ({
      id: String(i), kind: 'text', anchors: [{ timeMs: openMs, price: 9 }],
      text: 'note', locked: false, visible: true, style: { color: 'red', lineWidth: 1, lineStyle: 'solid' },
      meta: { author: 'owner', private: !i, untrustedText: false, createdAtMs: 0, updatedAtMs: 0 },
    }));
    adapter.setDrawings(items);
    adapter.replayTo(150);
    expect(widget.data.map(bar => bar.time)).toEqual([0]);
    expect(widget.drawings).toHaveLength(2);
    expect(widget.marks).toMatchObject([{ time: 100, kind: 'event', title: '<b>' }]);
    const view = adapter.getViewportSnapshot();
    expect(view.drawings.map(d => d.id)).toEqual(['1']);
    expect(view.indicators[0]!.points).toEqual([series.points[0]]);
    const request = { symbol: 'OKX_PERP:ETH-USDT', timeframe: '1h', countBack: 10, signal: new AbortController().signal } as const;
    expect(await widget.options.feed!.getBars(request)).toEqual(widget.data);
    expect(await widget.options.feed!.getBars({ ...request, before: 0 })).toEqual([]);
    expect(adapter.updateDrawingAs('2', { text: 'future' }, 'agent')).toBe(false);
    expect(adapter.removeDrawingAs('2', 'agent')).toBe(false);
    expect(() => adapter.updateDrawingAs('1', { anchors: items[2]!.anchors }, 'mcp')).toThrow();
    expect(JSON.parse(adapter.exportDrawingStore()).drawings).toEqual(items);
    adapter.replayTo(99);
    expect(widget.data).toEqual([]);
    adapter.exitReplay();
    expect(widget.data).toHaveLength(3);
    expect(widget.drawings).toHaveLength(3);
    expect(widget.marks.map(m => m.kind)).toEqual(['event', 'news', 'news']);
    expect(adapter.getViewportSnapshot().indicators).toEqual([series]);
  });

  it('maps viewport indices to ms, records native edits and protects private sketches', async () => {
    const { adapter, widget, events } = await setup();
    widget.emit('visibleRangeChange', { from: 1, to: 2 });
    expect(events.onViewportChange).toHaveBeenCalledWith({ visibleFromMs: 100, visibleToMs: 200 });
    widget.emit('priceRangeChange', { min: 4, max: 11 });
    expect(adapter.getViewportSnapshot()).toMatchObject({ priceMin: 4, priceMax: 11 });
    adapter.setDefaultOwnerPrivate(true);
    widget.drawings.push({
      id: 'native', type: 'brush', anchors: [{ time: 100, price: 7 }], visible: true, locked: false,
      style: { color: 'blue', lineWidth: 1, lineStyle: 'solid' },
    });
    widget.emit('drawingCreate', { id: 'native' });
    widget.drawings[0]!.style.text = 'edited';
    widget.emit('drawingUpdate', { id: 'native' });
    const [d] = adapter.getDrawings();
    expect(d).toMatchObject({
      kind: 'custom', engineType: 'brush', text: 'edited',
      meta: { author: 'owner', private: true, untrustedText: false },
    });
    expect(() => adapter.removeDrawingAs(d!.id, 'mcp')).toThrowError(expect.objectContaining({ code: 'PRIVACY_VIOLATION' }));
    expect(adapter.getViewportSnapshot().drawings).toEqual([]);
    widget.emit('drawingRemove', { id: 'native' });
    expect(adapter.getDrawings()).toEqual([]);
    expect(events.onDrawingChange).toHaveBeenCalledTimes(3);
  });

  it('forwards capture options, handles unavailable images and unmounts host pages', async () => {
    const { adapter, widget } = await setup();
    await adapter.captureImage('webp', 3);
    expect(widget.screenshotDataURL).toHaveBeenCalledWith({ type: 'webp', pixelRatio: 3 });
    widget.screenshotDataURL.mockReturnValueOnce(null);
    await expect(adapter.captureImage()).rejects.toThrow('screenshot unavailable');
    const unmount = adapter.mountExternalPanel({ id: 'janus-ai', label: 'AI', element: {} });
    expect(widget.addDockPage).toHaveBeenCalledWith(expect.objectContaining({ id: 'janus-ai', icon: 'barChart' }));
    unmount();
    adapter.destroy();
    expect(widget.remove).toHaveBeenCalledOnce();
    expect(widget.destroy).toHaveBeenCalledOnce();
  });
});

describe('native grid', () => {
  it('waits for the host snapshot on native selection and drops abandoned history', async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const feedBridge = { getBars: vi.fn(async () => snapshot.bars) };
    const { widget, adapter } = await setup({ feedBridge, onUserMarketSelect: () => pending });
    const signal = new AbortController();
    const req = { symbol: 'OKX_PERP:ETH-USDT', timeframe: '5m', countBack: 10, signal: signal.signal } as const;
    widget.setTimeframe('5m');
    const stale = widget.options.feed!.getBars(req);
    signal.abort();
    widget.setSymbol('BINANCE:BTCUSDT');
    const fresh = widget.options.feed!.getBars({
      ...req, symbol: 'BINANCE:BTCUSDT', signal: new AbortController().signal,
    });
    adapter.setSnapshot({ ...snapshot, meta: {
      ...snapshot.meta, timeframe: '5m', market: { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' },
    } });
    finish();
    expect(await stale).toEqual([]);
    expect(await fresh).toEqual(widget.data);
    expect(feedBridge.getBars).not.toHaveBeenCalled();
  });

  it('keeps primary bars, versions and canonical studies in lockstep while leaving overlays alone', async () => {
    const { adapter, widget } = await setup();
    const meta = { ...snapshot.meta, snapshotVersion: 'b'.repeat(64) };
    const event: LiveBarEvent = {
      type: 'live_bar', market: meta.market, timeframe: meta.timeframe, meta,
      bar: { ...snapshot.bars[2]!, close: 6 }, indicators: [{ ...series, snapshotVersion: meta.snapshotVersion }],
    };
    adapter.setStructureOverlays(STRUCTURE_OVERLAY_IDS);
    expect(adapter.applyLiveBar(event)).toBe(true);
    expect(adapter.getCurrentSnapshot()?.bars.at(-1)?.close).toBe(6);
    expect(adapter.getViewportSnapshot().replay.snapshotVersion).toBe(meta.snapshotVersion);
    expect(adapter.getActiveIndicators()).toEqual([series.spec]);
    expect(adapter.getStructureOverlays()).toEqual(STRUCTURE_OVERLAY_IDS);
    adapter.setStructureOverlays(['fvg', 'fvg']);
    expect(adapter.getStructureOverlays()).toEqual(['fvg']);
    expect(adapter.applyLiveBar({ ...event, bar: snapshot.bars[0]! })).toBe(false);
    const bar = { ...event.bar, openMs: 300, closeMs: 400 };
    expect(adapter.applyLiveBar({ ...event, bar, meta: { ...meta, barCount: 4 } })).toBe(true);
    expect(widget.replaceIndicator).toHaveBeenCalledOnce();
    expect(widget.updateLastBar).toHaveBeenCalledTimes(2);
    expect(adapter.applyLiveBar({ ...event, bar: { ...bar, openMs: 400, closeMs: 500 } })).toBe(true);
    expect(widget.data.map(b => b.time)).toEqual([200, 300, 400]);
    expect(widget.updateLastBar).toHaveBeenCalledTimes(2);
    adapter.replayTo(300);
    expect(adapter.applyLiveBar(event)).toBe(false);
    expect(widget.data.map(b => b.time)).toEqual([200]);
    expect(snapshot.bars[2]!.close).toBe(8);
  });

  it('routes native changes, history, search, quotes and secondary streams without duplicating the primary', async () => {
    const onUserMarketSelect = vi.fn();
    const onChartCreated = vi.fn();
    const stop = vi.fn();
    const feedBridge = {
      getBars: vi.fn(async () => snapshot.bars),
      subscribeBars: vi.fn((_req, onBar) => { onBar(snapshot.bars[0]); return stop; }),
      subscribeQuotes: vi.fn(() => stop),
      searchSymbols: vi.fn(async () => []),
    };
    const { adapter, widget } = await setup({ onUserMarketSelect, onChartCreated, feedBridge, watchlist: { quotes: true } });
    expect(onUserMarketSelect).not.toHaveBeenCalled();
    expect(adapter.getGridLayout()).toBe('1x1');
    adapter.setGridLayout('3x3');
    expect(onChartCreated).toHaveBeenCalledTimes(9);
    adapter.setGridSync({ crosshair: false, time: true });
    expect(adapter.getGridSync()).toMatchObject({ time: true, crosshair: false, drawings: false });
    adapter.setUI('desk');
    expect(adapter.getUI()).toBe('desk');
    const req = { symbol: 'OKX_PERP:ETH-USDT', timeframe: '1h', countBack: 2, signal: new AbortController().signal } as const;
    const primary = widget.options.feed!;
    const subscriber = { connection: vi.fn(), bar: vi.fn() } as unknown as FeedSubscriber;
    const release = primary.subscribeBars(req, subscriber);
    adapter.setStreamConnectionState('reconnecting');
    expect(subscriber.connection).toHaveBeenCalledWith('reconnecting');
    release();
    adapter.setStreamConnectionState('connected');
    expect(subscriber.connection).toHaveBeenCalledOnce();
    expect(feedBridge.subscribeBars).not.toHaveBeenCalled();
    expect(await primary.getBars(req)).toEqual(widget.data.slice(-2));
    expect(await primary.getBars({ ...req, symbol: 'BAD:ETH' })).toEqual([]);
    expect(feedBridge.getBars).not.toHaveBeenCalled();
    expect(await primary.getBars({ ...req, before: 200 })).toEqual(widget.data.slice(0, 2));
    await widget.options.searchSymbols!('eth', req.signal);
    expect(feedBridge.searchSymbols).toHaveBeenCalledWith('eth');
    const end = primary.subscribeQuotes!([req.symbol], vi.fn());
    expect(feedBridge.subscribeQuotes).toHaveBeenCalledOnce();
    const secondary = (adapter.getGrid() as unknown as TestGrid).getWidget(1)!.options.feed!;
    expect(await secondary.getBars(req)).toEqual(widget.data.slice(-2));
    const off = secondary.subscribeBars(req, subscriber);
    expect(subscriber.bar).toHaveBeenCalledWith(widget.data[0], true);
    off();
    end();
    expect(stop).toHaveBeenCalledTimes(2);
    adapter.replayTo(150);
    expect(await secondary.getBars(req)).toEqual(widget.data);
    expect(onUserMarketSelect).not.toHaveBeenCalled();
    widget.setTimeframe('5m');
    widget.setSymbol('BINANCE:BTCUSDT');
    expect(onUserMarketSelect.mock.calls).toEqual([
      [snapshot.meta.market, '5m'], [{ venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' }, '5m'],
    ]);
  });

  it('only mirrors visible public drawings and retracts them when marked private', async () => {
    const { adapter, widget } = await setup();
    adapter.setGridLayout('1x2');
    const secondary = (adapter.getGrid() as unknown as TestGrid).getWidget(1)!;
    secondary.setSymbol(widget.getSymbol()!);
    adapter.setGridSync({ drawings: true });
    widget.drawings.push({
      id: 'native', type: 'horizontalLine', anchors: [{ time: 100, price: 7 }], visible: true, locked: false,
      style: { color: 'blue', lineWidth: 1, lineStyle: 'solid' },
    });
    widget.emit('drawingCreate', { id: 'native' });
    expect(secondary.drawings).toHaveLength(1);
    adapter.updateDrawing(adapter.getDrawings()[0]!.id, { meta: { private: true } });
    expect(secondary.drawings).toHaveLength(0);
    expect(adapter.getViewportSnapshot().drawings).toHaveLength(0);
  });
});
