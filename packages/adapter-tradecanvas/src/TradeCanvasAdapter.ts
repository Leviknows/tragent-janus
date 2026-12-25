import type { Chart, DataFeed, FeedSubscriber, OHLCBar, Quote, SymbolInfo } from '@tradecanvas/chart';
import {
  ChartWidgetGrid, type ChartWidget, type ChartWidgetOptions, type GridLayout,
  type WatchlistOptions as NativeWatchlistOptions, type WidgetFeatures, type WidgetGridSync,
  type WidgetUIPreset,
} from '@tradecanvas/chart/widget';
import {
  DrawingStoreFileSchema, formatMarketId, JanusServiceError, parseMarketId, TimeframeSchema,
  type Bar, type BarSnapshot, type ChartAdapter, type ChartAdapterEvents, type DrawingAuthor,
  type DrawingIR, type DrawingPatch, type EventMarkOverlay, type ExternalPanelSlotSpec,
  type IndicatorSeries, type IndicatorSpec, type LiveBarEvent, type LiveStreamState, type MarketRef,
  type PriceLineOverlay, type RendererMode, type ReplayState, type Timeframe, type ViewportSnapshot,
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
  replay: false, layouts: false, shareView: false, dragDropImport: false,
  customTimeframes: false, 'statusBar.rangeTimeframe': false,
};

export const STRUCTURE_OVERLAY_IDS = ['candlepatterns', 'fvg', 'orderblocks', 'rsidiv', 'svp'] as const;
export type StructureOverlayId = typeof STRUCTURE_OVERLAY_IDS[number];

export interface AdapterFeedBridge {
  getBars(req: { market: MarketRef; timeframe: Timeframe; countBack: number; before?: number }): Promise<Bar[]>;
  subscribeBars?(
    req: { market: MarketRef; timeframe: Timeframe },
    onBar: (bar: Bar) => void,
    onStatus?: (state: LiveStreamState) => void,
  ): () => void;
  searchSymbols?(query: string): Promise<SymbolInfo[]>;
  subscribeQuotes?(symbols: readonly string[], onQuotes: (quotes: Quote[]) => void): () => void;
}

// The SDK expects a QuoteSource. Hosts opt into the cell's bridge with a boolean.
export type WatchlistOptions = Omit<NativeWatchlistOptions, 'quotes'> & { quotes?: boolean };

export interface TradeCanvasAdapterOptions {
  renderer?: RendererMode;
  ui?: WidgetUIPreset;
  watchlist?: WatchlistOptions;
  symbols?: readonly SymbolInfo[];
  feedBridge?: AdapterFeedBridge;
  onUserMarketSelect?: (market: MarketRef, timeframe: Timeframe) => void;
  onChartCreated?: (widget: ChartWidget, index: number) => void;
}

export function canApplyLiveBar(snapshot: BarSnapshot | null, replayActive: boolean, event: LiveBarEvent): boolean {
  if (!snapshot || replayActive || snapshot.meta.asOfMs !== null || event.meta.asOfMs !== null) return false;
  const { market, timeframe } = snapshot.meta;
  return event.timeframe === timeframe && event.meta.timeframe === timeframe &&
    formatMarketId(event.market) === formatMarketId(market) &&
    formatMarketId(event.meta.market) === formatMarketId(market);
}

// Keep the existing TradeCanvas toolbar independent of the Vela provider's additional intervals.
const toolbarTimeframes: Timeframe[] = ['1m', '5m', '15m', '1h', '4h', '1d'];

function marketRequest(symbol: string, timeframe: string) {
  const interval = TimeframeSchema.safeParse(timeframe);
  if (!interval.success) return null;
  try { return { market: parseMarketId(symbol), timeframe: interval.data }; }
  catch { return null; }
}

function toOHLC({ openMs, open, high, low, close, volume }: Bar): OHLCBar {
  return { time: openMs, open, high, low, close, volume };
}

export class TradeCanvasAdapter implements ChartAdapter {
  private grid?: ChartWidgetGrid;
  private widget?: ChartWidget;
  private programmaticSync = 0;
  private selection?: Promise<void>;
  private primarySubscriber?: FeedSubscriber;
  private streamState?: LiveStreamState;
  private readonly renewQuotes = new Set<() => void>();
  private readonly structure = new Map<StructureOverlayId, string>();
  private linkDrawings = false;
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

  private cellFeed(index: number): DataFeed {
    const bridge = this.options.feedBridge;
    const primary = index === 0;
    const matches = (symbol: string, timeframe: string) => {
      const meta = this.snapshot?.meta;
      return meta && symbol === formatMarketId(meta.market) && timeframe === meta.timeframe;
    };
    return {
      name: 'janus-bridge',
      pagesBack: !!bridge,
      supportedTimeframes: toolbarTimeframes,
      searchSymbols: bridge?.searchSymbols?.bind(bridge),
      subscribeQuotes: (symbols, onQuotes) => {
        let stop: (() => void) | undefined;
        const renew = () => {
          stop?.();
          stop = undefined;
          if (!this.replay.active) {
            stop = bridge?.subscribeQuotes?.(symbols, quotes => {
              if (!this.replay.active) onQuotes(quotes);
            });
          }
        };
        this.renewQuotes.add(renew);
        renew();
        return () => { this.renewQuotes.delete(renew); stop?.(); };
      },
      getBars: async ({ before, symbol, timeframe, countBack, signal }) => {
        // Native picks start the widget's own read immediately after onSymbolChange.
        // Wait for the host's versioned read instead of racing it with a second RPC.
        if (primary && this.selection && before === undefined && !matches(symbol, timeframe) &&
            symbol === this.widget?.getSymbol() && timeframe === this.widget.getTimeframe()) {
          await this.selection;
          if (signal.aborted) return [];
        }
        if (primary && before === undefined && matches(symbol, timeframe)) {
          return this.displayed.slice(-countBack).map(toOHLC);
        }
        const request = marketRequest(symbol, timeframe);
        if (!bridge || !request || signal.aborted) return [];
        const bars = await bridge.getBars({ ...request, countBack, before });
        if (signal.aborted) return [];
        // The user selection or a replay may have completed while history was in flight.
        if (primary && before === undefined && matches(symbol, timeframe)) {
          return this.displayed.slice(-countBack).map(toOHLC);
        }
        const cutoff = this.replay.asOfMs;
        return bars.filter(bar => (before === undefined || bar.openMs < before) &&
          (cutoff === null || bar.closeMs <= cutoff)).slice(-countBack).map(toOHLC);
      },
      subscribeBars: ({ symbol, timeframe }, subscriber) => {
        if (primary) {
          // Only applyLiveBar owns the main series and its canonical snapshot version.
          if (!this.snapshot || matches(symbol, timeframe)) {
            this.primarySubscriber = subscriber;
            // Replaying a terminal state here would make the SDK reconnect forever.
            if (this.streamState && this.streamState !== 'disconnected' && this.streamState !== 'error') {
              subscriber.connection(this.streamState);
            }
          }
          return () => {
            if (this.primarySubscriber === subscriber) this.primarySubscriber = undefined;
          };
        }
        const request = marketRequest(symbol, timeframe);
        if (this.replay.active || !request || !bridge?.subscribeBars) return () => {};
        return bridge.subscribeBars(request, bar => {
          if (!this.replay.active) subscriber.bar(toOHLC(bar), bar.closed);
        }, state => { if (!this.replay.active) subscriber.connection(state); });
      },
    };
  }

  private cellOptions(index: number): ChartWidgetOptions {
    const { ui = 'graphite', watchlist, symbols } = this.options;
    const feed = this.cellFeed(index);
    const select = () => {
      if (this.programmaticSync || !this.widget) return;
      if (index === 0) {
        const request = marketRequest(this.widget.getSymbol(), this.widget.getTimeframe());
        if (request && this.options.onUserMarketSelect) {
          this.selection = Promise.resolve(this.options.onUserMarketSelect(request.market, request.timeframe));
        }
      }
      if (this.linkDrawings) queueMicrotask(() => this.projectLinkedDrawings());
    };
    return {
      feed, symbol: symbols?.[index]?.symbol ?? 'BINANCE:BTCUSDT', timeframe: '1h', symbols,
      watchlist: watchlist && {
        ...watchlist, quotes: watchlist.quotes === false ? false : { subscribeQuotes: feed.subscribeQuotes! },
      },
      searchSymbols: feed.searchSymbols && (query => feed.searchSymbols!(query)),
      timeframes: [...toolbarTimeframes], historyLimit: 1500,
      locale: 'zh-CN', theme: 'dark', ui,
      trading: false, layouts: false, features: NO_TRADING_FEATURES,
      resampleTimeframes: false, feedQuietAfter: 0,
      chartOptions: {
        numberLocale: 'zh-CN', renderer: this.options.renderer ?? 'webgl',
        features: {
          trading: false, replay: false, timeframes: [...toolbarTimeframes],
          defaultTimeframeFavorites: [...toolbarTimeframes],
        },
      },
      onSymbolChange: select, onTimeframeChange: select,
      onPanelChange: panel => {
        if (panel === 'watchlist' && this.replay.active) this.grid?.getWidget(index)?.closePanel();
      },
    };
  }

  async mount(container: unknown, events: ChartAdapterEvents = {}): Promise<void> {
    if (this.grid) throw new Error('Chart already mounted');
    ensureZhLocale();
    this.events = events;
    this.grid = new ChartWidgetGrid(container as HTMLElement, {
      layout: '1x1', bar: false, layouts: false,
      sync: { crosshair: true, symbol: false, interval: false, time: false, drawings: false, replay: false },
      // The grid otherwise disables the dock, even for a single cell.
      widget: { features: { dock: true }, ui: this.options.ui ?? 'graphite', locale: 'zh-CN' },
      cells: Array.from({ length: 9 }, (_, i) => this.cellOptions(i)),
      onChartAdd: this.options.onChartCreated,
    });
    const widget = this.grid.getWidget(0);
    if (!widget) throw new Error('Primary chart unavailable');
    this.widget = widget;
    const chart = widget.getChart();
    this.sync = new DrawingSync(chart, () => this.replay.asOfMs, items => {
      if (this.linkDrawings) this.projectLinkedDrawings();
      events.onDrawingChange?.(items);
    });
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
    // Flush the widget's initial asynchronous history before accepting a snapshot.
    await this.syncWidget(widget, widget.getSymbol());
  }

  private syncWidget(widget: ChartWidget, symbol: string, timeframe?: Timeframe): Promise<void> {
    // The SDK emits change callbacks synchronously, before awaiting history. A user
    // pick while a network read is pending must still be allowed to supersede it.
    this.programmaticSync++;
    try {
      const pending: Promise<void>[] = [];
      if (!timeframe || widget.getSymbol() !== symbol) pending.push(widget.setSymbol(symbol));
      if (timeframe && widget.getTimeframe() !== timeframe) pending.push(widget.setTimeframe(timeframe));
      return Promise.all(pending).then(() => {});
    } finally { this.programmaticSync--; }
  }

  destroy(): void {
    this.grid?.destroy();
    this.grid = undefined;
    this.primarySubscriber = undefined;
    this.selection = undefined;
    this.streamState = undefined;
    this.renewQuotes.clear();
    this.structure.clear();
    this.linkDrawings = false;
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

  getGrid(): ChartWidgetGrid {
    if (!this.grid) throw new Error('Chart not mounted');
    return this.grid;
  }

  getGridLayout(): GridLayout { return this.getGrid().getLayout(); }
  setGridLayout(layout: GridLayout): void {
    // Never park a copy that could later be restored after its owner made it private.
    if (this.linkDrawings) this.projectLinkedDrawings(false);
    this.getGrid().setLayout(layout);
    this.projectLinkedDrawings();
  }

  getGridSync(): WidgetGridSync { return { ...this.getGrid().getSync(), drawings: this.linkDrawings }; }
  setGridSync(patch: Partial<WidgetGridSync>): void {
    // Native drawing relay copies the whole engine state (including private sketches)
    // in both directions. Only mirror public primary drawings to matching symbols.
    this.linkDrawings = patch.drawings ?? this.linkDrawings;
    this.getGrid().setSync({ ...patch, drawings: false, replay: false });
    this.projectLinkedDrawings();
  }

  private projectLinkedDrawings(enabled = this.linkDrawings): void {
    if (!this.grid || !this.snapshot) return;
    const prefix = 'janus-public:';
    const symbol = formatMarketId(this.snapshot.meta.market);
    const shared = enabled ? this.drawings.publicStates() : [];
    for (const widget of this.grid.getWidgets().slice(1)) {
      const chart = widget.getChart();
      const current = chart.getDrawings();
      const local = current.filter(item => !item.id.startsWith(prefix));
      const copies = widget.getSymbol() === symbol ? shared : [];
      if (copies.length || local.length !== current.length) {
        chart.setDrawings([...local, ...copies.map(item => ({
          ...structuredClone(item), id: prefix + item.id, locked: true,
        }))]);
      }
    }
  }

  setUI(preset: WidgetUIPreset): void { this.getGrid().setUI(preset); }
  getUI(): WidgetUIPreset { return this.getGrid().getUI().preset; }

  getStructureOverlays(): StructureOverlayId[] {
    const instances = new Set(this.getChart().getActiveIndicators().map(item => item.instanceId));
    for (const [id, instance] of this.structure) {
      if (!instances.has(instance)) this.structure.delete(id);
    }
    return [...this.structure.keys()];
  }

  setStructureOverlays(ids: readonly StructureOverlayId[]): void {
    const chart = this.getChart();
    this.getStructureOverlays();
    for (const [id, instance] of this.structure) {
      if (ids.includes(id)) continue;
      chart.removeIndicator(instance);
      this.structure.delete(id);
    }
    for (const id of ids) {
      if (!STRUCTURE_OVERLAY_IDS.includes(id) || this.structure.has(id)) continue;
      const instance = chart.addIndicator(id);
      if (instance) this.structure.set(id, instance);
    }
    chart.requestRender();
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
    const symbol = formatMarketId(market);
    const changed = !prev || formatMarketId(prev.market) !== symbol || prev.timeframe !== timeframe;
    const clockChanged = this.replay.asOfMs !== asOfMs;
    if (prev && prev.snapshotVersion !== snapshotVersion) this.setCanonicalIndicators([]);
    this.snapshot = snapshot;
    this.replay = {
      active: asOfMs !== null, asOfMs, snapshotVersion,
      playing: replay?.playing ?? false, speed: replay?.speed ?? 1,
    };
    this.project();
    if (widget.getSymbol() !== symbol || widget.getTimeframe() !== timeframe) {
      const shown = this.displayed;
      void this.syncWidget(widget, symbol, timeframe).then(() => {
        if (this.widget === widget && shown !== this.displayed) {
          widget.getChart().setData(this.displayed.map(toOHLC));
        }
      });
    }
    if (clockChanged) this.refreshFeeds();
    if (changed) this.events.onMarketChange?.(market, timeframe);
    this.events.onReplayChange?.(this.getReplayState());
  }

  applyLiveBar(event: LiveBarEvent): boolean {
    if (!canApplyLiveBar(this.snapshot, this.replay.active, event)) return false;
    const { bar, meta, indicators } = event;
    const last = this.displayed.at(-1);
    if (last && bar.openMs < last.openMs) return false;
    if (indicators) checkCanonicalSeries(indicators, meta.snapshotVersion);
    const bars = [...this.displayed];
    if (last?.openMs === bar.openMs) bars[bars.length - 1] = bar;
    else bars.push(bar);
    const trimmed = meta.barCount > 0 && bars.length > meta.barCount;
    this.displayed = trimmed ? bars.slice(-meta.barCount) : bars;
    this.snapshot = { meta, bars: [...this.displayed] };
    this.replay.snapshotVersion = meta.snapshotVersion;
    const chart = this.getChart();
    if (trimmed) chart.setData(this.displayed.map(toOHLC));
    else chart.updateLastBar(toOHLC(bar));
    if (indicators) this.setCanonicalIndicators(indicators);
    else if (this.getActiveIndicators().length) this.setCanonicalIndicators([]);
    chart.requestRender();
    return true;
  }

  setStreamConnectionState(state: LiveStreamState): void {
    // LiveStreamState is exactly the SDK's ConnectionState union.
    this.streamState = state;
    this.primarySubscriber?.connection(state);
  }

  /** Rebind watchlists and secondary streams when the source or replay clock changes. */
  refreshFeeds(): void {
    const grid = this.getGrid();
    const replay = this.replay.active;
    for (const renew of this.renewQuotes) renew();
    // Hide cached live quotes and invalidate comparisons before fetching as-of data.
    grid.setFeatures({ 'dock.watchlist': !replay, symbolInfo: !replay });
    for (const widget of grid.getWidgets()) {
      const chart = widget.getChart();
      if (replay) {
        if (widget.getOpenPanel() === 'watchlist') widget.closePanel();
        for (const { id } of chart.getCompareValues()) chart.updateCompareData(id, []);
        for (const symbol of chart.getRequiredSymbols()) chart.setSymbolSeries(symbol, null);
        for (const { interval, symbol } of chart.getRequiredIntervals()) chart.setIntervalSeries(interval, null, symbol);
      }
      if (widget !== this.widget) chart.setData([]);
    }
    // With symbol linking, one call already refreshes every cell.
    const reload = grid.getSync().symbol ? [this.getWidget()] : grid.getWidgets();
    for (const widget of reload) {
      void this.syncWidget(widget, widget.getSymbol());
    }
  }

  private project(): void {
    const chart = this.getChart();
    const { asOfMs } = this.replay;
    const bars = this.snapshot?.bars ?? [];
    this.priceRange = undefined;
    this.displayed = asOfMs === null ? bars : bars.filter(b => b.closeMs <= asOfMs);
    chart.setData(this.displayed.map(toOHLC));
    this.drawings.project();
    if (this.linkDrawings) this.projectLinkedDrawings();
    this.projectMarks();
    chart.requestRender();
  }

  replayTo(asOfMs: number): void {
    if (!Number.isSafeInteger(asOfMs) || asOfMs < 0) {
      throw new JanusServiceError('INVALID_PARAMS', 'Invalid replay cutoff', 400);
    }
    this.replay = { ...this.replay, active: true, asOfMs, playing: false };
    this.project();
    this.refreshFeeds();
    this.events.onReplayChange?.(this.getReplayState());
  }

  exitReplay(): void {
    this.replay = { ...this.replay, active: false, asOfMs: null, playing: false };
    this.project();
    this.refreshFeeds();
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
      id: spec.id, label: spec.label, icon: 'barChart', element: spec.element as HTMLElement,
      onShow: spec.onShow, onHide: spec.onHide,
    });
    return () => handle?.remove();
  }

  setRendererMode(mode: RendererMode) { return this.getChart().setRenderer(mode); }
  getRendererMode() { return this.getChart().getRenderer(); }
}
