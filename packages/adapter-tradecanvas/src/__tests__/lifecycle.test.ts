import { describe, expect, it, vi } from 'vitest';
import type { ChartMark, OHLCBar, DrawingState } from '@tradecanvas/chart';
import type { ChartWidgetOptions } from '@tradecanvas/chart/widget';
import type { BarSnapshot, DrawingIR, IndicatorSeries } from '@tragent-janus/protocol';
import { TradeCanvasAdapter } from '../TradeCanvasAdapter.js';

// The SDK requires an actual DOM to mount. Simulate only its public events and data boundaries.
class TestWidget {
  data: OHLCBar[] = [];
  marks: ChartMark[] = [];
  drawings: DrawingState[] = [];
  listeners = new Map<string, (event: { payload: unknown }) => void>();
  plugins = { register: vi.fn(), unregister: vi.fn() };
  requestRender = vi.fn();
  addIndicator = vi.fn(() => 'ema');
  getActiveIndicators = vi.fn(() => [{ id: 'janus-ema-0', instanceId: 'ema' }]);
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
  setSymbol(symbol: string) { this.options.symbol = symbol; }
  setTimeframe(tf: '1h') { this.options.timeframe = tf; }
  setData(bars: OHLCBar[]) { this.data = bars; }
  getData() { return this.data; }
  setMarks(marks: ChartMark[]) { this.marks = marks; }
  getVisibleTimeRange() { return null; }
  getUndoRedoState() { return { canRedo: false, canUndo: false }; }
  setDrawings(items: DrawingState[]) { this.drawings = items; }
  getDrawings() { return this.drawings; }
}

vi.mock('@tradecanvas/chart/widget', () => ({
  registerWidgetLocale: vi.fn(),
  get ChartWidget() { return TestWidget; },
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

async function setup() {
  const adapter = new TradeCanvasAdapter({ renderer: 'canvas' });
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
    const request = { symbol: 'ETH-USDT', timeframe: '1h', countBack: 10, signal: new AbortController().signal } as const;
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
    expect(widget.addDockPage).toHaveBeenCalledWith(expect.objectContaining({ id: 'janus-ai', icon: 'sparkles' }));
    unmount();
    adapter.destroy();
    expect(widget.remove).toHaveBeenCalledOnce();
    expect(widget.destroy).toHaveBeenCalledOnce();
  });
});
