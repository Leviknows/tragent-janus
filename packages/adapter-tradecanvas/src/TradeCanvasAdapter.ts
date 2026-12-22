import type { Chart, DataFeed, OHLCBar } from '@tradecanvas/chart';
import { ChartWidget, type WidgetFeatures } from '@tradecanvas/chart/widget';
import {
  DrawingStoreFileSchema, JanusServiceError, TimeframeSchema,
  type Bar, type BarSnapshot, type ChartAdapter, type ChartAdapterEvents, type DrawingAuthor,
  type DrawingIR, type DrawingPatch, type EventMarkOverlay, type ExternalPanelSlotSpec,
  type IndicatorSeries, type IndicatorSpec, type PriceLineOverlay, type RendererMode,
  type ReplayState, type ViewportSnapshot,
} from '@tragent-janus/protocol';
import { CanonicalIndicators, checkCanonicalSeries } from './canonicalIndicators.js';
import { DrawingSync } from './drawingSync.js';
import { ensureZhLocale } from './locale.js';
import { createPriceLinesOverlay } from './priceLinesOverlay.js';

export const NO_TRADING_FEATURES: WidgetFeatures = {
  accountPanel: false, orderTicket: false, tradeButtons: false, bracketOrders: false, depthLadder: false,
  'toolbar.trade': false, 'toolbar.bracketOrders': false, 'toolbar.accountPanel': false,
  'toolbar.depthLadder': false, 'dock.depthLadder': false,
  'menu.chart.order': false, 'menu.chart.orderTicket': false, 'menu.drawing.order': false,
  // Janus owns market selection, the replay clock and drawing persistence.
  replay: false, compare: false, layouts: false, shareView: false, dragDropImport: false,
  symbolSearch: false, symbolTyping: false, intervalTyping: false, customTimeframes: false,
  'toolbar.symbol': false, 'toolbar.timeframes': false, 'toolbar.timeframeMenu': false,
  'statusBar.rangeTimeframe': false, 'statusBar.connection': false,
};

export interface TradeCanvasAdapterOptions {
  renderer?: RendererMode;
}

function toOHLC({ openMs, open, high, low, close, volume }: Bar): OHLCBar {
  return { time: openMs, open, high, low, close, volume };
}

export class TradeCanvasAdapter implements ChartAdapter {
  private widget?: ChartWidget;
  private sync?: DrawingSync;
  private events: ChartAdapterEvents = {};
  private snapshot: BarSnapshot | null = null;
  private replay: ReplayState = {
    active: false, playing: false, asOfMs: null, speed: 1, snapshotVersion: null,
  };
  private displayed: Bar[] = [];
  private priceRange?: { min: number; max: number };
  private canonical = new CanonicalIndicators();
  private readonly overlay = createPriceLinesOverlay();
  private lines: PriceLineOverlay[] = [];
  private marks: EventMarkOverlay[] = [];

  constructor(private readonly options: TradeCanvasAdapterOptions = {}) {}

  async mount(container: unknown, events: ChartAdapterEvents = {}): Promise<void> {
    if (this.widget) throw new Error('Chart already mounted');
    ensureZhLocale();
    this.events = events;
    const feed: DataFeed = {
      name: 'janus-snapshot',
      pagesBack: false,
      supportedTimeframes: TimeframeSchema.options,
      getBars: async ({ before, symbol, timeframe, countBack }) => {
        const meta = this.snapshot?.meta;
        if (before !== undefined || symbol !== meta?.market.symbol || timeframe !== meta.timeframe) return [];
        return this.displayed.slice(-countBack).map(toOHLC);
      },
      subscribeBars: () => () => {},
    };
    this.widget = new ChartWidget(container as HTMLElement, {
      feed, symbol: 'BTCUSDT', timeframe: '1h', historyLimit: 1500,
      locale: 'zh-CN', theme: 'dark', ui: 'graphite',
      trading: false, layouts: false, features: NO_TRADING_FEATURES,
      resampleTimeframes: false,
      chartOptions: {
        numberLocale: 'zh-CN', renderer: this.options.renderer ?? 'webgl',
        features: { trading: false, replay: false },
      },
    });
    const chart = this.getChart();
    this.sync = new DrawingSync(chart, () => this.replay.asOfMs, items => events.onDrawingChange?.(items));
    chart.plugins.register({ kind: 'overlay', plugin: this.overlay });
    chart.on('priceRangeChange', ({ payload }) => { this.priceRange = payload; });
    chart.on('visibleRangeChange', ({ payload }) => {
      const data = chart.getData();
      const from = data[payload.from]?.time;
      const to = data[payload.to]?.time;
      if (from !== undefined && to !== undefined) {
        events.onViewportChange?.({ visibleFromMs: from, visibleToMs: to });
      }
    });
    // Finish the empty feed's initial load before accepting the first synchronous setSnapshot.
    await this.widget.setSymbol(this.widget.getSymbol());
  }

  destroy(): void {
    this.widget?.destroy();
    this.widget = undefined;
    this.sync = undefined;
    this.events = {};
    this.snapshot = null;
    this.displayed = [];
    this.canonical = new CanonicalIndicators();
    this.lines = [];
    this.overlay.setLines([]);
    this.marks = [];
    this.priceRange = undefined;
    this.replay = { active: false, playing: false, asOfMs: null, speed: 1, snapshotVersion: null };
  }

  getWidget(): ChartWidget {
    if (!this.widget) throw new Error('Chart not mounted');
    return this.widget;
  }

  getChart(): Chart { return this.getWidget().getChart(); }

  private get drawings(): DrawingSync {
    if (!this.sync) throw new Error('Chart not mounted');
    return this.sync;
  }

  private get meta() {
    if (!this.snapshot) throw new JanusServiceError('SNAPSHOT_NOT_FOUND', 'No active snapshot', 404);
    return this.snapshot.meta;
  }

  getCurrentSnapshot(): BarSnapshot | null { return this.snapshot; }
  getDisplayedBars(): Bar[] { return [...this.displayed]; }

  setSnapshot(snapshot: BarSnapshot, replay?: ReplayState): void {
    const { market, timeframe, asOfMs, snapshotVersion } = snapshot.meta;
    const widget = this.getWidget();
    const prev = this.snapshot?.meta;
    const changed = prev?.market.symbol !== market.symbol || prev.market.venue !== market.venue ||
      prev.market.marketType !== market.marketType || prev.timeframe !== timeframe;
    if (prev && prev.snapshotVersion !== snapshotVersion) this.setCanonicalIndicators([]);
    this.snapshot = snapshot;
    this.replay = {
      active: asOfMs !== null, asOfMs, snapshotVersion,
      playing: replay?.playing ?? false, speed: replay?.speed ?? 1,
    };
    this.project();
    if (changed) {
      const shown = this.displayed;
      const pending: Promise<void>[] = [];
      if (widget.getSymbol() !== market.symbol) pending.push(widget.setSymbol(market.symbol));
      if (widget.getTimeframe() !== timeframe) pending.push(widget.setTimeframe(timeframe));
      // The widget reloads its feed asynchronously on a symbol/interval switch.
      // A replay or a second snapshot may have superseded those bars in the meantime.
      if (pending.length) void Promise.all(pending).then(() => {
        if (this.widget === widget && shown !== this.displayed) {
          widget.getChart().setData(this.displayed.map(toOHLC));
        }
      });
      this.events.onMarketChange?.(market, timeframe);
    }
    this.events.onReplayChange?.(this.getReplayState());
  }

  private project(): void {
    const chart = this.getChart();
    const { asOfMs } = this.replay;
    const bars = this.snapshot?.bars ?? [];
    this.displayed = asOfMs === null ? bars : bars.filter(b => b.closeMs <= asOfMs);
    chart.setData(this.displayed.map(toOHLC));
    this.drawings.project();
    this.projectMarks();
    chart.requestRender();
  }

  replayTo(asOfMs: number): void {
    if (!Number.isSafeInteger(asOfMs) || asOfMs < 0) {
      throw new JanusServiceError('INVALID_PARAMS', 'Invalid replay cutoff', 400);
    }
    this.replay = { ...this.replay, active: true, asOfMs, playing: false };
    this.project();
    this.events.onReplayChange?.(this.getReplayState());
  }

  exitReplay(): void {
    this.replay = { ...this.replay, active: false, asOfMs: null, playing: false };
    this.project();
    this.events.onReplayChange?.(this.getReplayState());
  }

  getReplayState(): ReplayState { return { ...this.replay }; }

  setCanonicalIndicators(series: readonly IndicatorSeries[]): void {
    checkCanonicalSeries(series, this.meta.snapshotVersion);
    this.canonical.replace(this.getChart(), series);
    this.getChart().requestRender();
  }

  getActiveIndicators(): IndicatorSpec[] { return this.canonical.active(this.getChart()).map(s => s.spec); }

  getDrawings(): DrawingIR[] { return this.drawings.store.visibleForReplay(this.replay.asOfMs); }
  setDrawings(items: readonly DrawingIR[]): void { this.drawings.replace(items); }
  addDrawing(item: DrawingIR, caller: DrawingAuthor = 'owner'): string {
    return this.drawings.add(item, caller);
  }
  updateDrawing(id: string, patch: DrawingPatch): boolean {
    return this.updateDrawingAs(id, patch, 'owner');
  }
  updateDrawingAs(id: string, patch: DrawingPatch, caller: DrawingAuthor): boolean {
    return this.drawings.update(id, patch, caller);
  }
  removeDrawing(id: string): boolean { return this.removeDrawingAs(id, 'owner'); }
  removeDrawingAs(id: string, caller: DrawingAuthor): boolean {
    return this.drawings.remove(id, caller);
  }
  setDefaultOwnerPrivate(v: boolean): void { this.drawings.ownerPrivate = v; }
  getDefaultOwnerPrivate(): boolean { return this.drawings.ownerPrivate; }
  undo(): boolean { return this.getChart().undo(); }
  redo(): boolean { return this.getChart().redo(); }

  exportDrawingStore(): string {
    return this.drawings.store.serialize(this.meta.market, this.meta.timeframe);
  }

  importDrawingStore(json: string): void {
    const file = DrawingStoreFileSchema.parse(JSON.parse(json));
    const { market, timeframe } = this.meta;
    if (market.venue !== file.market.venue || market.marketType !== file.market.marketType ||
        market.symbol !== file.market.symbol || timeframe !== file.timeframe) {
      throw new JanusServiceError('INVALID_PARAMS', 'Drawing file belongs to a different market or interval', 400);
    }
    this.setDrawings(file.drawings);
  }

  setPriceLines(lines: readonly PriceLineOverlay[]): void {
    this.lines = [...lines];
    this.overlay.setLines(this.lines);
    this.getChart().requestRender();
  }

  getPriceLines(): PriceLineOverlay[] { return [...this.lines]; }

  setMarks(marks: readonly EventMarkOverlay[]): void {
    this.marks = [...marks];
    this.projectMarks();
  }

  getMarks(): EventMarkOverlay[] { return [...this.marks]; }

  getDisplayedMarks(): EventMarkOverlay[] {
    const { asOfMs } = this.replay;
    return this.marks.filter(mark => asOfMs === null || mark.timeMs <= asOfMs);
  }

  private projectMarks(): void {
    this.getChart().setMarks(this.getDisplayedMarks().map(mark => ({
      id: mark.id, time: mark.timeMs, kind: mark.kind === 'news' ? 'news' : 'event',
      color: mark.color, title: mark.title, label: mark.label, text: mark.group,
    })));
  }

  getViewportSnapshot(): ViewportSnapshot {
    const { market, timeframe, snapshotVersion } = this.meta;
    const bars = this.displayed;
    const range = this.getChart().getVisibleTimeRange();
    const times = new Set(bars.map(b => b.openMs));
    return {
      market, timeframe, snapshotVersion, replay: this.getReplayState(),
      visibleFromMs: range?.from ?? bars[0]?.openMs ?? 0,
      visibleToMs: range?.to ?? bars.at(-1)?.openMs ?? 0,
      priceMin: bars.length ? this.priceRange?.min ?? Math.min(...bars.map(b => b.low)) : 0,
      priceMax: bars.length ? this.priceRange?.max ?? Math.max(...bars.map(b => b.high)) : 0,
      indicators: this.canonical.active(this.getChart()).map(s => ({
        ...s, points: s.points.filter(p => times.has(p.openMs)),
      })),
      drawings: this.drawings.store.visibleForAgent(this.replay.asOfMs),
    };
  }

  async captureImage(format: 'png' | 'webp' = 'png', pixelRatio = 2, publicOnly = false): Promise<string> {
    const capture = () => this.getChart().screenshotDataURL({ type: format, pixelRatio });
    const url = publicOnly ? this.drawings.publicCapture(capture) : capture();
    if (!url) throw new Error('TradeCanvas screenshot unavailable');
    return url;
  }

  mountExternalPanel(spec: ExternalPanelSlotSpec): () => void {
    const handle = this.getWidget().addDockPage({
      id: spec.id, label: spec.label, icon: 'sparkles', element: spec.element as HTMLElement,
      onShow: spec.onShow, onHide: spec.onHide,
    });
    return () => handle?.remove();
  }

  setRendererMode(mode: RendererMode) { return this.getChart().setRenderer(mode); }
  getRendererMode() { return this.getChart().getRenderer(); }
}
