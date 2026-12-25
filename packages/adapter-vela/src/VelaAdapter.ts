import {
  createTheme, DataUnavailableError, registerSidePanel, registerWidgetAttachment, sharedBarStore,
  type BarRange, type DataProvider, type MarketSwitch, type OHLCV, type SerializedDrawing, type ScriptingEngine,
  type SidebarComposition, type ThemeInput, type UiTheme, type Vela, type WidgetContext,
} from '@luxalgo/vela';
import type { TopbarComposition } from '@luxalgo/vela/widget';
import { sanitizeState, VelaWorkspace, type CellSeed, type ChartCell } from '@luxalgo/vela/workspace';
import {
  DrawingStoreFileSchema, formatMarketId, JanusServiceError, parseMarketId, TimeframeSchema,
  ViewportSnapshotSchema, type Bar, type BarSnapshot, type ChartAdapter, type ChartAdapterEvents,
  type DrawingAuthor, type DrawingIR, type DrawingPatch, type EventMarkOverlay, type ExternalPanelSlotSpec,
  type IndicatorSeries, type IndicatorSpec, type LiveBarEvent, type LiveStreamState, type MarketQuote,
  type MarketRef, type PriceLineOverlay, type RendererMode, type ReplayState, type Timeframe,
  type ViewportSnapshot,
} from '@tragent-janus/protocol';
import {
  checkCanonicalSeries, ensureCanonicalNativesRegistered, sanitizeOverlayLabel, VelaCanonicalManager,
} from './canonicalIndicators.js';
import { fromVelaLayout, registerJanusLayouts, toVelaLayout, type VelaGridLayout } from './gridLayouts.js';
import { isCrossTimeframeDrawing } from './drawingsStore.js';
import { VelaDrawingSync } from './drawingSync.js';
import { SecondaryDrawings } from './secondaryDrawings.js';
import { ensureVelaZhLocale } from './locale.js';
import { defaultResolveSymbolIcon } from './symbolIcons.js';

export * from './gridLayouts.js';

export interface VelaGridSettings {
  primary: number;
  active: number;
  cells: {
    market: MarketRef;
    timeframe: Timeframe;
    style: string;
    natives: { type: string; inputs: Record<string, string | number | boolean>; visible?: boolean }[];
    comparisons: { market: MarketRef; scale: 'same' | 'new-pane' | 'new-scale'; visible?: boolean }[];
  }[];
}

export interface VelaSymbolInfo {
  symbol: string;
  description?: string;
  exchange?: string;
  type?: string;
  pricePrecision?: number;
}

export interface VelaWatchlistList {
  id: string;
  name: string;
  symbols: string[];
}

export interface VelaAdapterFeedBridge {
  getBars(req: { market: MarketRef; timeframe: Timeframe; countBack: number; before?: number }): Promise<Bar[]>;
  subscribeBars?(
    req: { market: MarketRef; timeframe: Timeframe },
    onBar: (bar: Bar) => void,
    onStatus?: (state: LiveStreamState) => void,
  ): () => void;
  searchSymbols?(query: string): Promise<VelaSymbolInfo[]>;
  subscribeQuotes?(symbols: readonly string[], onQuotes: (quotes: MarketQuote[]) => void): () => void;
}

export type AdapterFeedBridge = VelaAdapterFeedBridge;

export const VELA_THEME_PRESETS = ['dark', 'light', 'graphite', 'midnight'] as const;
export type VelaThemePreset = typeof VELA_THEME_PRESETS[number];

export const VELA_THEME_INPUTS: Record<VelaThemePreset, ThemeInput> = {
  dark: { base: 'dark' },
  light: { base: 'light' },
  graphite: {
    base: 'dark', accent: '#93c5fd',
    colors: { background: '#191b20', text: '#e4e7eb', grid: '#282c33', border: '#363b44' },
  },
  midnight: {
    base: 'dark', accent: '#67e8f9',
    colors: { background: '#090f20', text: '#e2e8f0', grid: '#162238', border: '#23334e' },
  },
};

export const VELA_THEMES: Record<VelaThemePreset, UiTheme> = {
  dark: createTheme(VELA_THEME_INPUTS.dark),
  light: createTheme(VELA_THEME_INPUTS.light),
  graphite: createTheme(VELA_THEME_INPUTS.graphite),
  midnight: createTheme(VELA_THEME_INPUTS.midnight),
};

export interface VelaGridSync {
  crosshair: boolean;
  symbol: boolean;
  interval: boolean;
  time: boolean;
  style?: boolean;
  drawings: boolean;
}

export interface VelaSidePanelSpec extends ExternalPanelSlotSpec {
  icon?: string;
  order?: number;
  width?: number;
  minWidth?: number;
  maxWidth?: number;
  resizable?: boolean;
}

export interface VelaAdapterOptions {
  renderer?: RendererMode;
  theme?: VelaThemePreset;
  symbols?: readonly VelaSymbolInfo[];
  feedBridge?: VelaAdapterFeedBridge;
  engines?: Record<string, () => ScriptingEngine>;
  topbar?: TopbarComposition;
  sidebar?: boolean | SidebarComposition;
  symbolMenuFromKey?: boolean;
  resolveSymbolIcon?: (symbol: { ticker: string; prefix?: string; provider?: string }) => string | undefined;
  onUserMarketSelect?: (market: MarketRef, timeframe: Timeframe) => void;
  onChartCreated?: (chart: Vela, cellId: string) => void;
}

export function canApplyLiveBar(snapshot: BarSnapshot | null, replayActive: boolean, event: LiveBarEvent): boolean {
  if (!snapshot || replayActive || snapshot.meta.asOfMs !== null || event.meta.asOfMs !== null) return false;
  const { market, timeframe } = snapshot.meta;
  return event.timeframe === timeframe && event.meta.timeframe === timeframe &&
    formatMarketId(event.market) === formatMarketId(market) &&
    formatMarketId(event.meta.market) === formatMarketId(market);
}

const intervals: Record<Timeframe, string> = {
  '1m': '1', '3m': '3', '5m': '5', '15m': '15', '30m': '30', '45m': '45',
  '1h': '60', '2h': '120', '3h': '180', '4h': '240', '6h': '360', '8h': '480', '12h': '720',
  '1d': 'D', '1w': 'W', '1M': 'M',
};

export function normalizeVelaTimeframe(tf: string): Timeframe | null {
  const value = tf.trim();
  if (value === '1D' || value === '1440') return '1d';
  if (value === '1W') return '1w';
  if (value === '1mo') return '1M';
  return TimeframeSchema.options.find(t => t === value || intervals[t] === value) ?? null;
}

export function toVelaTimeframe(tf: Timeframe): string {
  // The widget reads an "m" suffix as months. Use bare minutes for intraday minute bars.
  return tf.endsWith('m') || tf === '1M' || tf === '1w' ? intervals[tf] : tf;
}

function toVelaBar({ openMs, open, high, low, close, volume }: Bar): OHLCV {
  return { time: openMs, open, high, low, close, volume };
}

function toVelaBars(bars: readonly Bar[]): OHLCV[] {
  return bars.map(toVelaBar);
}

const providers = ['binance', 'binance_perp', 'okx', 'okx_perp'] as const;
const defaultTopbar: TopbarComposition = {
  left: ['symbol', 'compare', 'timeframes', 'style', 'layout', 'indicators', 'undo-redo', 'actions'],
  right: ['actions', 'panels', 'screenshot', 'fullscreen'],
};
const initialReplay: ReplayState = {
  active: false, playing: false, asOfMs: null, speed: 1, snapshotVersion: null,
};
const copyPrefix = 'janus-public:';

function marketOf(chart: Vela, symbol: string): MarketRef | null {
  try { return parseMarketId(chart.data.canonicalSymbol(symbol) ?? symbol); }
  catch { return null; }
}

// Vela 0.11.5 CachingDataFeed reuses a window with at least bars - 1 closed
// rows, even for data: []. Read its seriesKey without evicting other charts.
function cachedSeries(chart: Vela, symbol: string, timeframe: string): readonly OHLCV[] {
  const resolved = chart.data.resolve(symbol);
  if (!resolved) return [];
  const session = chart.market.session;
  const suffix = session && session !== 'regular' ? '|' + session : '';
  return sharedBarStore.get(`${resolved.provider}|${resolved.ticker}|${timeframe}${suffix}`) ?? [];
}

function inlineMarket(chart: Vela, symbol: string, timeframe: string, data: OHLCV[]): MarketSwitch {
  if (data.length) return { symbol, timeframe, data };
  const cached = cachedSeries(chart, symbol, timeframe);
  // A cold load with an explicit range skips progressive backfill.
  const bars = Math.max(chart.market.bars ?? 320, cached.length + 2);
  return { symbol, timeframe, data, bars, visibleRange: 'ALL' };
}

/** Keep client studies separate from canonical series, price lines and scripts. */
export function nativeStudySettings(chart: Vela) {
  return chart.indicators().flatMap(handle =>
    handle.nativeType && !handle.nativeType.startsWith('janus.')
      ? [{ type: handle.nativeType, inputs: handle.inputValues(), visible: handle.visible }] : []);
}

export class VelaAdapter implements ChartAdapter {
  private readonly instanceId = crypto.randomUUID();
  private ws?: VelaWorkspace;
  private primary?: ChartCell;
  private container?: HTMLElement;
  private widgetCtx?: WidgetContext;
  private detach?: () => void;
  private events: ChartAdapterEvents = {};
  private sync?: VelaDrawingSync;
  private readonly canonical = new VelaCanonicalManager();
  private readonly secondary = new Map<string, SecondaryDrawings>();
  private readonly scriptingEngines = new Map<string, () => ScriptingEngine>();
  private readonly panels = new Map<string, { register(): void; unregister(): void }>();
  private gridLayout: VelaGridLayout = '1x1';
  private linkDrawings = false;
  private themePreset: VelaThemePreset;
  private rendererMode: RendererMode;
  private snapshot: BarSnapshot | null = null;
  private replay = { ...initialReplay };
  private displayed: Bar[] = [];
  private offline = false;
  private lines: PriceLineOverlay[] = [];
  private marks: EventMarkOverlay[] = [];
  private streamState?: LiveStreamState;
  private primaryOnBar?: (bar: OHLCV) => void;
  private readonly aliasStreams = new Set<(bar: OHLCV) => void>();
  private programmaticSync = 0;
  private pendingMarket = Promise.resolve();
  private readonly cellLoads = new Map<string, Promise<void>>();
  private readonly replayReads = new Map<string, Promise<Bar[]>>();

  constructor(private readonly options: VelaAdapterOptions = {}) {
    this.themePreset = options.theme ?? 'dark';
    this.rendererMode = options.renderer ?? 'auto';
  }

  private matches(market: MarketRef, timeframe: Timeframe | null): boolean {
    const meta = this.snapshot?.meta;
    return meta?.timeframe === timeframe && formatMarketId(meta.market) === formatMarketId(market);
  }

  private buildProviders(): Record<string, () => DataProvider> {
    const { feedBridge, symbols } = this.options;
    const catalog = symbols?.length ? Promise.resolve(symbols) : feedBridge?.searchSymbols?.('') ?? Promise.resolve([]);
    return Object.fromEntries(providers.map(name => {
      const prefix = name.toUpperCase();
      const marketFor = (ticker: string) => parseMarketId(`${prefix}:${ticker}`);
      const entries = catalog.then(items => items.filter(info =>
        formatMarketId(parseMarketId(info.symbol)).startsWith(prefix + ':')));
      const make = (): DataProvider => ({
        resolveSymbolIcon: sym => (this.options.resolveSymbolIcon ?? defaultResolveSymbolIcon)(sym),
        listSymbols: async () => (await entries).map(info => ({
          ticker: parseMarketId(info.symbol).symbol, description: info.description,
          type: info.type ?? 'crypto', prefix,
        })),
        getSymbolInfo: async ticker => {
          const info = (await entries).find(entry => parseMarketId(entry.symbol).symbol === ticker);
          return {
            ticker, prefix, session: '24x7', type: info?.type ?? 'crypto',
            description: info?.description, exchange: info?.exchange,
            mintick: info?.pricePrecision === undefined ? undefined : 10 ** -info.pricePrecision,
            timeframes: { finest: '1', default: '60', list: Object.values(intervals) },
          };
        },
        getBars: (ticker, tf, range) => this.readBars(marketFor(ticker), tf, range),
        subscribe: (ticker, tf, onBar) => this.subscribe(marketFor(ticker), tf, onBar),
      });
      return [name, make];
    }));
  }

  private async readBars(market: MarketRef, tf: string, range: BarRange & { before?: number }): Promise<OHLCV[]> {
    const timeframe = normalizeVelaTimeframe(tf);
    if (!timeframe) throw new DataUnavailableError({ reason: 'timeframe', finest: '1', default: '60' });
    // Vela bounds history by inclusive open time. The bridge's cursor is exclusive.
    const cursor = range.before ?? (range.to === undefined ? undefined : range.to + 1);
    if (cursor === undefined && this.matches(market, timeframe)) return toVelaBars(this.displayed);
    const bridge = this.options.feedBridge;
    if (!bridge || this.offline) return [];
    const cutoff = this.replay.asOfMs;
    const before = cutoff === null ? cursor : Math.min(cursor ?? cutoff, cutoff);
    if (before !== undefined && before <= 0) return [];
    const countBack = range.limit ?? 320;
    // The inline switch for a secondary and Vela's fallback read for data: []
    // belong to one request. Never share a read across different replay clocks.
    const key = cutoff !== null && cursor === undefined && range.from === undefined
      ? `${formatMarketId(market)}|${timeframe}|${cutoff}` : undefined;
    const ws = this.ws;
    const request = (key && this.replayReads.get(key)) || bridge.getBars({ market, timeframe, countBack, before });
    if (key) this.replayReads.set(key, request);
    let bars: Bar[];
    try { bars = await request; }
    finally {
      if (key && this.replayReads.get(key) === request) this.replayReads.delete(key);
    }
    if (ws !== this.ws || this.offline) return [];
    // A snapshot or a rewind may have overtaken the history request.
    if (cursor === undefined && this.matches(market, timeframe)) return toVelaBars(this.displayed);
    const { asOfMs } = this.replay;
    const byTime = new Map<number, OHLCV>();
    for (const bar of bars) {
      if ((before !== undefined && bar.openMs >= before) ||
          (range.from !== undefined && bar.openMs < range.from) ||
          (asOfMs !== null && bar.closeMs > asOfMs)) continue;
      byTime.set(bar.openMs, toVelaBar(bar));
    }
    return [...byTime.values()].sort((a, b) => a.time - b.time).slice(-countBack);
  }

  private subscribe(market: MarketRef, tf: string, onBar: (bar: OHLCV) => void): () => void {
    const timeframe = normalizeVelaTimeframe(tf);
    if (!timeframe || this.replay.active || this.offline) return () => {};
    // Vela shares one upstream for every cell on this series. Only versioned
    // Janus events may advance it while the primary owns the series.
    if (this.matches(market, timeframe)) {
      // The cache treats e.g. "60" and "1h" as distinct upstreams. A
      // secondary on the other spelling must not displace the primary.
      if (tf !== toVelaTimeframe(timeframe)) {
        this.aliasStreams.add(onBar);
        return () => { this.aliasStreams.delete(onBar); };
      }
      this.primaryOnBar = onBar;
      return () => { if (this.primaryOnBar === onBar) this.primaryOnBar = undefined; };
    }
    const primary = this.primary?.chart;
    const current = primary?.market;
    if (primary && current?.symbol && current.timeframe === tf) {
      const selected = marketOf(primary, current.symbol);
      if (selected && formatMarketId(selected) === formatMarketId(market)) return () => {};
    }
    let stopped = false;
    const stop = this.options.feedBridge?.subscribeBars?.({ market, timeframe }, bar => {
      if (!stopped && !this.replay.active && !this.offline && !this.matches(market, timeframe)) {
        onBar(toVelaBar(bar));
      }
    });
    return () => { stopped = true; stop?.(); };
  }

  private buildEngineFactories(): Record<string, () => ScriptingEngine> {
    return { ...this.options.engines, ...Object.fromEntries(this.scriptingEngines) };
  }

  registerScriptingEngine(language: string, factory: () => ScriptingEngine): void {
    this.scriptingEngines.set(language, factory);
    for (const cell of this.ws?.cells() ?? []) cell.chart.registerEngine(language, factory());
  }

  async mount(container: unknown, events: ChartAdapterEvents = {}): Promise<void> {
    if (this.ws) throw new Error('Chart already mounted');
    const host = typeof container === 'string' ? document.querySelector<HTMLElement>(container) : container;
    if (!host) throw new Error('Vela mount container unavailable');
    this.container = host as HTMLElement;
    this.events = events;
    try {
      await this.createWorkspace(this.container);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  private async createWorkspace(
    container: HTMLElement, cells?: Record<string, CellSeed>, sync?: VelaGridSync, primaryId?: string,
    local?: ReadonlyMap<string, ReturnType<Vela['drawings']['toJSON']>>,
  ) {
    ensureVelaZhLocale();
    registerJanusLayouts();
    ensureCanonicalNativesRegistered();
    this.detach = registerWidgetAttachment({
      id: 'janus.adapter.' + this.instanceId,
      mount: ctx => {
        if (ctx.host.parentElement !== container || this.widgetCtx) return () => {};
        this.widgetCtx = ctx;
        return () => { if (this.widgetCtx === ctx) this.widgetCtx = undefined; };
      },
    });
    const engines = this.buildEngineFactories();
    const ws = this.ws = new VelaWorkspace(container, {
      layout: toVelaLayout(this.gridLayout), cells,
      symbol: this.options.symbols?.[0]?.symbol ?? 'BINANCE:BTCUSDT',
      timeframe: '1h', timeframes: TimeframeSchema.options.map(toVelaTimeframe), bars: 320,
      live: Boolean(this.options.feedBridge), volume: false, animations: false, persist: false,
      locale: 'zh-CN', theme: VELA_THEMES[this.themePreset],
      nativeBackend: this.rendererMode === 'auto' ? 'auto' : this.rendererMode === 'canvas' ? 'canvas2d' : 'webgl2',
      // Keep the primary chart alive across the native 4 × 4 picker (no backend change).
      maxWebglCells: 16,
      providers: this.buildProviders(), engines, topbar: this.options.topbar ?? defaultTopbar,
      ...(this.options.sidebar !== undefined ? { sidebar: this.options.sidebar } : {}),
      symbolMenuFromKey: this.options.symbolMenuFromKey ?? true,
      sync: {
        crosshair: false, symbol: sync?.symbol, timeframe: sync?.interval,
        viewport: sync?.time, style: sync?.style, drawings: false,
      },
    });
    this.reflectTheme();
    this.guardDrawingSync(ws);
    // Vela checks renderer support when enabling sync. The constructor reads
    // its initial options before it has created any cells.
    if (sync?.crosshair ?? true) ws.sync.set('crosshair', true);
    // ws.chart follows focus. Snapshot ownership stays with the original cell.
    if (primaryId && ws.cell(primaryId)) ws.setActiveCell(primaryId);
    this.primary = ws.active;
    // The SDK picker calls setLayout directly, including with a LayoutDefinition.
    // Park public copies before shrinking the grid and keep the snapshot owner alive.
    const setLayout = ws.setLayout.bind(ws);
    ws.setLayout = layout => {
      this.projectLinkedDrawings('park');
      if (this.primary) ws.setActiveCell(this.primary.id);
      setLayout(layout);
    };
    const chart = this.primary.chart;
    this.sync = new VelaDrawingSync(chart, () => this.replay.asOfMs, items => {
      if (this.linkDrawings) this.projectLinkedDrawings();
      this.events.onDrawingChange?.(items);
    });
    chart.on('market:changed', ({ symbol, timeframe }) => {
      const market = marketOf(chart, symbol);
      const tf = normalizeVelaTimeframe(timeframe);
      if (market && tf && !this.programmaticSync && !this.matches(market, tf)) {
        this.options.onUserMarketSelect?.(market, tf);
      }
      if (this.linkDrawings) this.projectLinkedDrawings();
    });
    chart.on('viewport:changed', ({ from, to }) => {
      this.events.onViewportChange?.({ visibleFromMs: from, visibleToMs: to });
    });
    chart.on('theme:changed', theme => {
      const preset = VELA_THEME_PRESETS.find(key => VELA_THEMES[key].chart.background === theme.background);
      if (preset) {
        this.themePreset = preset;
        this.reflectTheme();
      }
    });

    const wire = (cell: ChartCell) => {
      this.guardComparisons(cell);
      const chart = cell.chart;
      for (const [language, factory] of this.scriptingEngines) {
        if (engines[language] !== factory) chart.registerEngine(language, factory());
      }
      // A symbol pick from Vela normally goes straight through its warmed
      // feed. Supersede that load before it paints any cached future rows.
      chart.on('load:start', () => {
        if (!this.replay.active && !this.offline) return;
        queueMicrotask(() => {
          if (this.ws !== ws || ws.cell(cell.id) !== cell || this.cellLoads.has(cell.id)) return;
          if (this.primary === cell && this.programmaticSync) return;
          if (this.replay.active || this.offline) this.refreshCell(cell);
        });
      });
      if (cell !== this.primary) {
        const project = () => this.projectSecondary(cell);
        const projectMarket = () => {
          if (this.linkDrawings) this.projectLinkedDrawings(cell);
          else project();
        };
        chart.on('load:start', projectMarket);
        chart.on('drawing:history', project);
        chart.on('drawing:edited', project);
        chart.on('drawing:replaced', () => this.secondary.get(cell.id)?.replaced(chart));
        chart.on('market:changed', projectMarket);
        if (this.snapshot) this.refreshCell(cell, !this.useInlineData);
      }
      this.options.onChartCreated?.(chart, cell.id);
    };
    ws.on('cell:created', ({ id }) => {
      const cell = ws.cell(id);
      if (cell) wire(cell);
      if (this.linkDrawings) this.projectLinkedDrawings();
    });
    ws.on('cell:destroyed', ({ id }) => this.cellLoads.delete(id));
    ws.on('layout:changed', ({ layout }) => {
      this.gridLayout = fromVelaLayout(layout);
      this.projectLinkedDrawings();
    });
    // Restore user sketches before load:start can re-project scoped reviews.
    for (const [id, doc] of local ?? []) ws.cell(id)?.chart.drawings.fromJSON(doc);
    for (const cell of ws.cells()) wire(cell);
    for (const panel of this.panels.values()) panel.register();
    if (this.panels.size) ws.refreshActions();
    await ws.chart.ready();
  }

  private guardDrawingSync(ws: VelaWorkspace): void {
    // The toolbar calls this instance's sync.set directly. state:changed is
    // debounced by 500 ms, too late to stop native copies and drag previews.
    const nativeSet = ws.sync.set;
    ws.sync.set = (kind, setting) => {
      if (kind !== 'drawings') return nativeSet(kind, setting);
      nativeSet('drawings', false);
      if (setting) {
        // With the native switch always off, each toolbar click requests "on".
        this.linkDrawings = !this.linkDrawings;
        this.projectLinkedDrawings();
      }
    };
    // applyState is the one other public entry point. It bypasses sync.set
    // and rehydrates drawings synchronously, so filter the link before restore.
    const applyState = ws.applyState;
    ws.applyState = state => {
      const doc = sanitizeState(state);
      if (!doc) return;
      if (doc.sync) doc.sync.drawings = false;
      applyState.call(ws, doc);
    };
    ws.sync.set('drawings', false);
  }

  getWorkspace(): VelaWorkspace {
    if (!this.ws) throw new Error('Chart not mounted');
    return this.ws;
  }

  getWidgetContext(): WidgetContext | undefined { return this.widgetCtx; }

  getChart(): Vela {
    if (!this.primary) throw new Error('Chart not mounted');
    return this.primary.chart;
  }

  private get drawings(): VelaDrawingSync {
    if (!this.sync) throw new Error('Chart not mounted');
    return this.sync;
  }

  private get meta() {
    if (!this.snapshot) throw new JanusServiceError('SNAPSHOT_NOT_FOUND', 'No active snapshot', 404);
    return this.snapshot.meta;
  }

  private get useInlineData(): boolean {
    return this.replay.active || this.offline || !this.options.feedBridge;
  }

  getCurrentSnapshot(): BarSnapshot | null { return this.snapshot; }
  getDisplayedBars(): Bar[] { return [...this.displayed]; }
  setStreamConnectionState(state: LiveStreamState): void {
    this.streamState = state;
    if (state === 'disconnected') this.clearComparisons();
    this.refreshCompareButton();
  }
  getStreamConnectionState(): LiveStreamState | undefined { return this.streamState; }

  async whenReady(): Promise<void> {
    await this.getChart().ready();
    await this.pendingMarket;
    await Promise.all(this.cellLoads.values());
  }

  setSnapshot(snapshot: BarSnapshot, replay?: ReplayState, offline = false): void {
    const { market, timeframe, asOfMs, snapshotVersion } = snapshot.meta;
    const prev = this.snapshot?.meta;
    const changed = !this.matches(market, timeframe);
    const clockChanged = asOfMs !== this.replay.asOfMs || this.offline !== offline;
    if (prev && prev.snapshotVersion !== snapshotVersion) this.setCanonicalIndicators([]);
    this.snapshot = snapshot;
    this.offline = offline;
    this.replay = {
      active: asOfMs !== null, asOfMs, snapshotVersion,
      playing: replay?.playing ?? false, speed: replay?.speed ?? 1,
    };
    this.project(clockChanged || changed || this.useInlineData);
    if (changed) this.events.onMarketChange?.(market, timeframe);
    this.events.onReplayChange?.(this.getReplayState());
  }

  private setPrimaryMarket(next: MarketSwitch): void {
    const ws = this.getWorkspace();
    const chart = this.getChart();
    if (next.data !== undefined) this.primaryOnBar = undefined;
    this.programmaticSync++;
    // The event lands asynchronously, even for inline data. Superseded calls
    // also settle, and must not release a later workspace's guard.
    this.pendingMarket = chart.setMarket(next).finally(() => {
      if (this.ws === ws) this.programmaticSync--;
    });
    // The adapter setters are synchronous. Retain the rejection for whenReady()
    // and report it even when the host does not await the optional barrier.
    void this.pendingMarket.catch(error => console.error('Vela market switch failed', error));
  }

  private liveMarket(chart: Vela, symbol: string, timeframe: string): MarketSwitch {
    const bars = Math.max(1, this.displayed.length);
    const request = { symbol, timeframe, force: true, bars };
    const cached = cachedSeries(chart, symbol, timeframe);
    if (!cached.length || cached.length < bars - 1) return request;

    // A warm merge must neither fill snapshot gaps nor reuse a superseded
    // last bar. Vela merges all but the provider's final (forming) row.
    const first = this.displayed[0]?.openMs ?? 0;
    const closed = new Set(this.displayed.slice(0, -1).map(b => b.openMs));
    if (cached.some(b => b.time >= first && !closed.has(b.time))) {
      return { ...request, bars: cached.length + 2, visibleRange: 'ALL' };
    }
    return request;
  }

  private project(refreshSecondary: boolean): void {
    const { market, timeframe } = this.meta;
    const { asOfMs } = this.replay;
    if (this.useInlineData) this.clearComparisons();
    this.refreshCompareButton();
    const bars = this.snapshot!.bars;
    this.displayed = asOfMs === null ? [...bars] : bars.filter(b => b.closeMs <= asOfMs);
    const symbol = formatMarketId(market);
    const tf = toVelaTimeframe(timeframe);
    const chart = this.getChart();
    this.setPrimaryMarket(this.useInlineData
      ? inlineMarket(chart, symbol, tf, toVelaBars(this.displayed))
      : this.liveMarket(chart, symbol, tf));
    this.drawings.project();
    this.projectMarks();
    this.canonical.setPriceLines(chart, this.lines);
    this.projectLinkedDrawings();
    for (const cell of this.getWorkspace().cells()) {
      if (cell !== this.primary) this.refreshCell(cell, !refreshSecondary);
    }
  }

  private refreshCell(cell: ChartCell, matchingOnly = false, target?: { symbol: string; timeframe: string }): void {
    const chart = cell.chart;
    const { symbol = cell.symbol, timeframe = cell.timeframe } = target ?? chart.market;
    const bars = chart.market.bars ?? 320;
    const request = { symbol, timeframe };
    const market = marketOf(chart, symbol);
    const tf = normalizeVelaTimeframe(timeframe);
    const matching = market && this.matches(market, tf);
    if (matchingOnly && !matching) return;
    const load = async () => {
      if (!this.useInlineData) {
        return chart.setMarket(matching ? this.liveMarket(chart, symbol, timeframe) : { ...request, bars, force: true });
      }
      if (matching) {
        return chart.setMarket(inlineMarket(chart, symbol, timeframe, toVelaBars(this.displayed)));
      }
      // Blank the old live series immediately, while the bounded read is in flight.
      const blank = chart.setMarket(inlineMarket(chart, symbol, timeframe, []));
      if (!market || !tf || this.offline || !this.options.feedBridge) return blank;
      const data = await this.readBars(market, timeframe, { limit: bars });
      if (this.cellLoads.get(cell.id) !== pending || this.ws?.cell(cell.id) !== cell ||
          chart.market.symbol !== symbol || chart.market.timeframe !== timeframe) return;
      if (!data.length) return blank;
      await chart.setMarket({ ...request, bars, data });
    };
    const pending: Promise<void> = load();
    this.trackCellLoad(cell, pending);
  }

  private trackCellLoad(cell: ChartCell, pending: Promise<void>): void {
    this.cellLoads.set(cell.id, pending);
    const done = () => {
      if (this.cellLoads.get(cell.id) === pending) this.cellLoads.delete(cell.id);
    };
    void pending.then(done, error => {
      done();
      console.error('Vela cell load failed', error);
    });
  }

  restorePrimaryMarket(): void {
    if (!this.snapshot) return;
    const chart = this.getChart();
    const { symbol, timeframe } = chart.market;
    const market = symbol && marketOf(chart, symbol);
    if (market && timeframe && this.matches(market, normalizeVelaTimeframe(timeframe))) return;
    // A local rewind has its own cutoff even when the retained live snapshot has none.
    // Undo an optimistic native switch without resetting that clock or unrelated cells.
    this.project(false);
  }

  refreshFeeds(): void {
    if (this.snapshot) return this.project(true);
    const { symbol, timeframe } = this.getChart().market;
    this.setPrimaryMarket({ symbol, timeframe, force: true });
    for (const cell of this.getWorkspace().cells()) {
      if (cell !== this.primary) this.refreshCell(cell);
    }
  }

  applyLiveBar(event: LiveBarEvent): boolean {
    if (!canApplyLiveBar(this.snapshot, this.replay.active, event)) return false;
    // Vela exposes the requested market immediately but emits market:changed
    // only after loading history. An old tick must not supersede that load
    // with a setMarket() back to the previous interval.
    const chart = this.getChart();
    const { symbol, timeframe } = chart.market;
    const requested = symbol && marketOf(chart, symbol);
    if (requested && timeframe && !this.matches(requested, normalizeVelaTimeframe(timeframe))) return false;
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
    if (!trimmed && this.primaryOnBar && !chart.market.offline) {
      this.primaryOnBar(toVelaBar(bar));
      for (const onBar of this.aliasStreams) onBar(toVelaBar(bar));
    } else {
      this.setPrimaryMarket({
        symbol: formatMarketId(meta.market), timeframe: toVelaTimeframe(meta.timeframe),
        data: toVelaBars(this.displayed), visibleRange: chart.getVisibleRange() ?? undefined,
      });
      // A matching secondary can keep the old shared upstream alive after
      // the primary has switched to inline data. Advance both in lockstep.
      for (const cell of this.getWorkspace().cells()) {
        if (cell === this.primary) continue;
        const { symbol, timeframe } = cell.chart.market;
        const market = symbol && marketOf(cell.chart, symbol);
        if (market && timeframe && this.matches(market, normalizeVelaTimeframe(timeframe))) {
          this.trackCellLoad(cell, cell.chart.setMarket({
            symbol, timeframe, data: toVelaBars(this.displayed),
            visibleRange: cell.chart.getVisibleRange() ?? undefined,
          }));
        }
      }
    }
    if (indicators) this.setCanonicalIndicators(indicators);
    else if (this.getActiveIndicators().length) this.setCanonicalIndicators([]);
    return true;
  }

  replayTo(asOfMs: number): void {
    if (!Number.isSafeInteger(asOfMs) || asOfMs < 0) {
      throw new JanusServiceError('INVALID_PARAMS', 'Invalid replay cutoff', 400);
    }
    this.replay = { ...this.replay, active: true, asOfMs, playing: false };
    this.project(true);
    this.events.onReplayChange?.(this.getReplayState());
  }

  exitReplay(): void {
    this.replay = { ...this.replay, active: false, asOfMs: null, playing: false };
    this.project(true);
    this.events.onReplayChange?.(this.getReplayState());
  }

  // The host timer advances via validated snapshots. Reflect its transport state
  // in viewport reads without emitting another seek or resubscribing the feed.
  setPlaybackStatus(playing: boolean, speed: number): void {
    if (this.replay.active && Number.isFinite(speed) && speed > 0 && speed <= 100) {
      this.replay = { ...this.replay, playing, speed };
    }
  }

  getReplayState(): ReplayState { return { ...this.replay }; }

  setCanonicalIndicators(series: readonly IndicatorSeries[]): void {
    checkCanonicalSeries(series, this.meta.snapshotVersion);
    this.canonical.replace(this.getChart(), series, this.meta.gaps);
  }

  getActiveIndicators(): IndicatorSpec[] {
    return this.canonical.active(this.getChart()).map(item => item.spec);
  }

  primaryDrawingPrice(id: string, at: number): number | undefined {
    const engineId = this.drawings.store.irToEngineId.get(id);
    if (!engineId) return;
    const value = this.getChart().drawings.valueAt(engineId, at);
    return value != null && Number.isFinite(value) && value > 0 ? value : undefined;
  }

  primaryDrawingId(engineId: string): string | undefined {
    return this.drawings.store.engineToIrId.get(engineId);
  }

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
  setDefaultOwnerPrivate(value: boolean): void { this.drawings.ownerPrivate = value; }
  getDefaultOwnerPrivate(): boolean { return this.drawings.ownerPrivate; }

  undo(): boolean {
    const { drawings } = this.getChart();
    if (!drawings.canUndo()) return false;
    drawings.undo();
    return true;
  }

  redo(): boolean {
    const { drawings } = this.getChart();
    if (!drawings.canRedo()) return false;
    drawings.redo();
    return true;
  }

  exportDrawingStore(): string {
    return this.drawings.store.serialize(this.meta.market, this.meta.timeframe);
  }

  importDrawingStore(json: string): void {
    const file = DrawingStoreFileSchema.parse(JSON.parse(json));
    if (formatMarketId(file.market) !== formatMarketId(this.meta.market) || file.timeframe !== this.meta.timeframe) {
      throw new JanusServiceError('INVALID_PARAMS', 'Drawing file belongs to a different market or interval', 400);
    }
    this.setDrawings(file.drawings);
  }

  setPriceLines(lines: readonly PriceLineOverlay[]): void {
    this.lines = [...lines];
    this.canonical.setPriceLines(this.getChart(), this.lines);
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
    const { marks } = this.getChart();
    const visible = this.getDisplayedMarks();
    for (const group of new Set(visible.map(item => item.group))) {
      marks.defineGroup({ id: group, label: sanitizeOverlayLabel(group) });
    }
    marks.set(visible.map(mark => ({
      id: mark.id, time: mark.timeMs, group: mark.group, title: sanitizeOverlayLabel(mark.title),
      glyph: { color: mark.color ?? '#3b82f6', letter: sanitizeOverlayLabel(mark.label).slice(0, 2) },
      content: { text: sanitizeOverlayLabel(mark.title) },
    })));
  }

  private get comparisonsEnabled(): boolean {
    return !!this.snapshot && !this.useInlineData && this.streamState !== 'disconnected';
  }

  private refreshCompareButton(): void {
    const button = this.ws?.root.querySelector?.<HTMLButtonElement>('button.vela-widget-compare');
    if (button) button.disabled = !this.comparisonsEnabled;
  }

  // Never let a restored comparison use Vela's warm cache in a bounded replay.
  // The picker uses addCompare; undo and pooled cells can bypass the picker.
  private guardComparisons(cell: ChartCell): void {
    const add = cell.addCompare;
    cell.addCompare = (symbol, placement) => {
      if (this.comparisonsEnabled && this.ws?.cell(cell.id) === cell) add.call(cell, symbol, placement);
    };
    const clearIfBlocked = () => {
      if (!this.comparisonsEnabled) this.clearComparisons([cell]);
    };
    clearIfBlocked();
    cell.chart.on('indicator:added', clearIfBlocked);
  }

  clearComparisons(cells: readonly ChartCell[] = this.ws?.cells() ?? []): void {
    for (const { chart } of cells) {
      for (const item of chart.indicators()) if (item.nativeType === 'compare') item.remove();
    }
  }

  // Use the cell's native comparison API so a shared axis remembers its
  // original mode, including across renderer remounts and workspace imports.
  private restoreComparison(
    cell: ChartCell, symbol: string, scale: unknown, visible?: boolean, inputs?: Record<string, string | boolean | number>,
  ): void {
    if (!this.comparisonsEnabled) return;
    const before = new Set(cell.chart.indicators().map(item => item.id));
    cell.addCompare(symbol, scale === 'new-scale' || scale === 'new-pane' ? scale : 'same');
    const added = cell.chart.indicators().find(item => item.nativeType === 'compare' && !before.has(item.id));
    if (inputs) added?.setInputs(inputs);
    if (visible === false) added?.setVisible(false);
  }

  getGridLayout(): VelaGridLayout { return this.gridLayout; }

  setGridLayout(layout: VelaGridLayout): void {
    this.getWorkspace().setLayout(toVelaLayout(layout));
  }

  // Portable profiles contain configuration only. The SDK state document also
  // contains drawings, scripts and pooled cells, so it is never exported here.
  gridSettings(): VelaGridSettings {
    const ws = this.getWorkspace();
    const cells = ws.cells();
    return {
      active: cells.indexOf(ws.active),
      primary: cells.findIndex(cell => cell === this.primary),
      cells: cells.map(cell => {
        const { chart } = cell;
        const market = cell === this.primary ? this.meta.market : marketOf(chart, chart.market.symbol ?? cell.symbol);
        const timeframe = cell === this.primary ? this.meta.timeframe :
          normalizeVelaTimeframe(chart.market.timeframe ?? cell.timeframe);
        if (!market || !timeframe) throw new Error('图格的品种或周期暂不支持保存');
        const settings = nativeStudySettings(chart);
        return {
          market, timeframe, style: cell.priceStyle,
          natives: cell === this.primary ? [] : settings.filter(item => item.type !== 'compare'),
          comparisons: settings.flatMap(({ type, inputs, visible }) => {
            if (type !== 'compare' || typeof inputs.symbol !== 'string') return [];
            const other = marketOf(chart, inputs.symbol);
            const scale = inputs.scale;
            return other ? [{ market: other, visible, scale: scale === 'new-pane' || scale === 'new-scale' ? scale : 'same' }] : [];
          }),
        };
      }),
    };
  }

  restoreGridCells(grid: VelaGridSettings | undefined, allowed: ReadonlySet<string>, sync: VelaGridSync): void {
    const ws = this.getWorkspace();
    if (!grid || !this.primary) return this.setGridSync({ style: false, ...sync });
    const slot = ws.cells()[grid.primary];
    if (!slot || ws.cells().length !== grid.cells.length) throw new Error('图格数量与布局不匹配');
    // Make the primary authoritative for linked fields. Some cells may still
    // be loading asynchronously when the native sync links are re-enabled.
    this.setGridSync({ symbol: false, interval: false, style: false, drawings: false });
    if (slot !== this.primary) ws.swapCells(slot.id, this.primary.id);
    this.clearComparisons();
    const cells = ws.cells();
    for (const [i, cell] of cells.entries()) {
      const { market, timeframe, style, natives, comparisons } = grid.cells[i]!;
      cell.setPriceStyle(style);
      if (cell !== this.primary) {
        this.refreshCell(cell, false, {
          symbol: formatMarketId(sync.symbol ? this.meta.market : market),
          timeframe: toVelaTimeframe(sync.interval ? this.meta.timeframe : timeframe),
        });
        for (const h of cell.chart.indicators()) if (h.nativeType && !h.nativeType.startsWith('janus.')) h.remove();
        for (const { type, inputs, visible } of natives) {
          if (!allowed.has(type)) continue;
          const h = cell.chart.addNativeIndicator(type, { inputs });
          if (visible === false) h.setVisible(false);
        }
      }
      for (const { market: other, scale, visible } of comparisons) {
        this.restoreComparison(cell, formatMarketId(other), scale, visible);
      }
    }
    ws.setActiveCell(this.primary.id);
    this.setGridSync(sync);
    ws.setActiveCell(cells[grid.active]!.id);
  }

  getGridSync(): VelaGridSync {
    const { sync } = this.getWorkspace();
    return {
      crosshair: Boolean(sync.get('crosshair')), symbol: Boolean(sync.get('symbol')),
      interval: Boolean(sync.get('timeframe')), time: Boolean(sync.get('viewport')),
      style: Boolean(sync.get('style')), drawings: this.linkDrawings,
    };
  }

  setGridSync(patch: Partial<VelaGridSync>): void {
    const { sync } = this.getWorkspace();
    sync.set('drawings', false);
    this.linkDrawings = patch.drawings ?? this.linkDrawings;
    if (patch.crosshair !== undefined) sync.set('crosshair', patch.crosshair);
    if (patch.symbol !== undefined) sync.set('symbol', patch.symbol);
    if (patch.interval !== undefined) sync.set('timeframe', patch.interval);
    if (patch.time !== undefined) sync.set('viewport', patch.time);
    if (patch.style !== undefined) sync.set('style', patch.style);
    this.projectLinkedDrawings();
  }

  private secondaryScope(chart: Vela) {
    const market = marketOf(chart, chart.market.symbol ?? '');
    const timeframe = normalizeVelaTimeframe(chart.market.timeframe ?? '');
    return market && timeframe ? formatMarketId(market) + '/' + timeframe : null;
  }

  private projectSecondary(cell: ChartCell) {
    const layers = this.secondary.get(cell.id);
    if (!layers || this.ws?.cell(cell.id) !== cell) return;
    layers.project(cell.chart, this.secondaryScope(cell.chart), this.replay.asOfMs);
  }

  // Native cell notebooks must never re-import a primary projection or a
  // review as a new owner drawing when switching markets.
  isSecondaryOverlay(cellId: string, doc: SerializedDrawing): boolean {
    return doc.id.startsWith(copyPrefix) || !!this.secondary.get(cellId)?.find(doc);
  }

  getSecondaryDrawings(): DrawingIR[] {
    const cell = this.getWorkspace().active;
    if (cell === this.primary) return [];
    const layers = this.secondary.get(cell.id) ?? new SecondaryDrawings();
    const scope = this.secondaryScope(cell.chart);
    return cell.chart.drawings.all().flatMap(d =>
      d.id.startsWith(copyPrefix) ? [] : layers.read(d, scope, this.replay.asOfMs));
  }

  addSecondaryDrawing(item: DrawingIR): string {
    const cell = this.getWorkspace().active;
    const scope = this.secondaryScope(cell.chart);
    if (cell === this.primary || !scope) throw Error('请返回原图格');
    const layers = this.secondary.get(cell.id) ?? new SecondaryDrawings();
    this.secondary.set(cell.id, layers);
    return layers.add(cell.chart, scope, item, this.replay.asOfMs);
  }

  adoptSecondaryDrawing(id: string): void {
    const cell = this.getWorkspace().active;
    if (cell === this.primary) return;
    const doc = cell.chart.drawings.all().find(d => d.id === id);
    if (doc) this.secondary.get(cell.id)?.adopt(doc);
  }

  private projectLinkedDrawings(target?: 'park' | ChartCell): void {
    if (!this.ws || !this.primary || !this.sync) return;
    const primary = this.primary.chart;
    const market = marketOf(primary, primary.market.symbol ?? '');
    const symbol = market && formatMarketId(market);
    const shared = target !== 'park' && this.linkDrawings && this.snapshot && symbol === formatMarketId(this.snapshot.meta.market)
      ? this.sync.publicSerializedDrawings() : [];
    const acrossIntervals = shared.filter(doc => {
      const id = this.primaryDrawingId(doc.id);
      const item = id && this.drawings.store.get(id);
      return !!item && isCrossTimeframeDrawing(item);
    });
    const cells = target && target !== 'park' ? [target] : this.ws.cells();
    for (const cell of cells) {
      if (cell === this.primary) continue;
      const chart = cell.chart;
      if (target === 'park') this.secondary.get(cell.id)?.project(chart, null, this.replay.asOfMs);
      else this.projectSecondary(cell);
      const doc = chart.drawings.toJSON();
      const local = doc.drawings.filter(item => !item.id.startsWith(copyPrefix));
      const other = marketOf(chart, chart.market.symbol ?? '');
      const sameInterval = normalizeVelaTimeframe(chart.market.timeframe ?? '') === this.snapshot?.meta.timeframe;
      const copies = other && formatMarketId(other) === symbol ? (sameInterval ? shared : acrossIntervals) : [];
      if (copies.length || local.length !== doc.drawings.length) {
        chart.drawings.fromJSON({
          ...doc, drawings: [...local, ...copies.map(item => ({
            ...structuredClone(item), id: copyPrefix + item.id, locked: true,
          }))],
        });
      }
    }
  }

  getThemePreset(): VelaThemePreset { return this.themePreset; }

  setThemePreset(preset: VelaThemePreset): void {
    this.themePreset = preset;
    this.ws?.setTheme(VELA_THEMES[preset]);
    this.reflectTheme();
  }

  private reflectTheme(): void {
    if (this.container) this.container.ownerDocument.documentElement.dataset.janusTheme =
      this.themePreset === 'light' ? 'light' : 'dark';
  }

  getViewportSnapshot(): ViewportSnapshot {
    const { market, timeframe, snapshotVersion } = this.meta;
    const chart = this.getChart();
    const range = chart.getVisibleRange();
    const visibleFromMs = range?.from ?? this.displayed[0]?.openMs ?? 0;
    const visibleToMs = range?.to ?? this.displayed.at(-1)?.openMs ?? 0;
    const visible = this.displayed.filter(b => b.openMs >= visibleFromMs && b.openMs <= visibleToMs);
    const times = new Set(this.displayed.map(b => b.openMs));
    return ViewportSnapshotSchema.parse({
      market, timeframe, snapshotVersion, replay: this.getReplayState(), visibleFromMs, visibleToMs,
      priceMin: visible.length ? Math.min(...visible.map(b => b.low)) : 0,
      priceMax: visible.length ? Math.max(...visible.map(b => b.high)) : 0,
      indicators: this.canonical.active(chart).map(series => ({
        ...series, points: series.points.filter(point => times.has(point.openMs)),
      })),
      drawings: this.drawings.store.visibleForAgent(this.replay.asOfMs),
    });
  }

  // The data canvas is the only plot layer accepting pointer input. Its context
  // also reflects a WebGL-to-Canvas fallback selected by the native renderer.
  private dataCanvas(): HTMLCanvasElement | undefined {
    return [...(this.primary?.host.querySelectorAll<HTMLCanvasElement>('canvas[dir="ltr"]') ?? [])]
      .find(canvas => canvas.style.pointerEvents !== 'none');
  }

  async captureImage(format: 'png' | 'webp' = 'png', pixelRatio = 2, publicOnly = false): Promise<string> {
    await this.whenReady();
    const capture = () => this.getChart().renderer.screenshotCanvas();
    const canvas = publicOnly ? this.drawings.publicCapture(capture) : capture();
    if (!canvas) throw new Error('Vela screenshot unavailable: screenshotCanvas() returned null');
    const width = this.dataCanvas()?.getBoundingClientRect().width ?? 0;
    const effectiveDpr = width > 0 ? canvas.width / width : 1;
    if (effectiveDpr > 0 && Math.abs(effectiveDpr - pixelRatio) > 0.05) {
      const out = canvas.ownerDocument.createElement('canvas');
      const scale = pixelRatio / effectiveDpr;
      out.width = Math.max(1, Math.round(canvas.width * scale));
      out.height = Math.max(1, Math.round(canvas.height * scale));
      const ctx = out.getContext('2d');
      if (!ctx) throw new Error('Vela screenshot scaling unavailable');
      ctx.drawImage(canvas, 0, 0, out.width, out.height);
      return out.toDataURL('image/' + format);
    }
    return canvas.toDataURL('image/' + format);
  }

  mountExternalPanel(spec: ExternalPanelSlotSpec): () => void {
    return this.mountSidePanel(spec);
  }

  mountSidePanel(spec: VelaSidePanelSpec): () => void {
    const ws = this.getWorkspace();
    const element = spec.element;
    if (!(element instanceof HTMLElement)) throw new TypeError('Expected an HTML panel element');
    const { id } = spec;
    const panel = {
      register: () => {
        panel.unregister = registerSidePanel({
          id, title: spec.label, icon: spec.icon ?? 'style-line',
          ...(spec.order !== undefined ? { order: spec.order } : {}),
          ...(spec.width !== undefined ? { width: spec.width } : {}),
          ...(spec.minWidth !== undefined ? { minWidth: spec.minWidth } : {}),
          ...(spec.maxWidth !== undefined ? { maxWidth: spec.maxWidth } : {}),
          ...(spec.resizable !== undefined ? { resizable: spec.resizable } : {}),
          mount: (ctx, body) => {
            if (ctx.host !== this.ws?.root) return;
            body.appendChild(element);
            let shown = false;
            const off = ctx.panels.onDidChange(() => {
              const open = ctx.panels.openId() === id;
              if (shown === open) return;
              shown = open;
              if (shown) spec.onShow?.();
              else spec.onHide?.();
            });
            return {
              destroy: () => {
                off();
                if (element.parentElement === body) element.remove();
                if (shown) spec.onHide?.();
              },
            };
          },
        });
      },
      unregister: () => {},
    };
    this.panels.get(id)?.unregister();
    this.panels.set(id, panel);
    panel.register();
    ws.refreshActions();
    return () => {
      if (this.panels.get(id) !== panel) return;
      this.panels.delete(id);
      panel.unregister();
      this.ws?.refreshActions();
    };
  }

  openExternalPanel(id: string, open = true): void { this.widgetCtx?.togglePanel(id, open); }

  getRendererMode(): 'canvas' | 'webgl' {
    const canvas = this.dataCanvas();
    if (canvas) return canvas.getContext('webgl2') ? 'webgl' : 'canvas';
    return this.rendererMode === 'webgl' ? 'webgl' : 'canvas';
  }

  async setRendererMode(mode: RendererMode): Promise<'canvas' | 'webgl'> {
    const ws = this.ws;
    if (this.rendererMode === mode) return this.getRendererMode();
    this.rendererMode = mode;
    if (!ws || !this.container) return this.getRendererMode();
    const sync = this.getGridSync();
    const studies = this.canonical.active(this.getChart());
    const drawings = [...this.drawings.store.masterDrawings.values()];
    const ownerPrivate = this.drawings.ownerPrivate;
    const open = this.widgetCtx?.panels.openId();
    const active = ws.active.id;
    const primaryId = this.primary?.id;
    this.projectLinkedDrawings('park');
    const seeds: Record<string, CellSeed> = {};
    const native = new Map<string, ReturnType<typeof nativeStudySettings>>();
    const local = new Map<string, ReturnType<Vela['drawings']['toJSON']>>();
    for (const cell of ws.cells()) {
      const { symbol, timeframe, bars } = cell.chart.market;
      const seed: CellSeed = { symbol, timeframe, bars, priceStyle: cell.priceStyle };
      if (cell !== this.primary) local.set(cell.id, cell.chart.drawings.toJSON());
      else if (this.snapshot && this.useInlineData) seed.data = toVelaBars(this.displayed);
      native.set(cell.id, nativeStudySettings(cell.chart));
      seeds[cell.id] = seed;
    }
    this.releaseWorkspace();
    await this.createWorkspace(this.container, seeds, sync, primaryId, local);
    const next = this.getWorkspace();
    this.drawings.ownerPrivate = ownerPrivate;
    this.drawings.store.replace(drawings);
    if (this.snapshot) {
      this.project(true);
      this.setCanonicalIndicators(studies);
    } else {
      this.drawings.project();
      this.projectMarks();
      this.canonical.setPriceLines(this.getChart(), this.lines);
    }
    for (const [id, settings] of native) {
      const cell = next.cell(id);
      if (!cell) continue;
      for (const { type, inputs, visible } of settings) {
        if (type === 'compare') {
          if (typeof inputs.symbol === 'string') this.restoreComparison(cell, inputs.symbol, inputs.scale, visible, inputs);
          continue;
        }
        const handle = cell.chart.addNativeIndicator(type, { inputs });
        if (!visible) handle.setVisible(false);
      }
    }
    next.setActiveCell(active);
    if (open) this.openExternalPanel(open);
    await this.whenReady();
    return this.getRendererMode();
  }

  private releaseWorkspace(): void {
    this.sync?.dispose();
    this.sync = undefined;
    this.canonical.clear();
    this.detach?.();
    this.detach = undefined;
    for (const panel of this.panels.values()) panel.unregister();
    this.ws?.destroy();
    this.ws = undefined;
    this.widgetCtx = undefined;
    this.primary = undefined;
    this.primaryOnBar = undefined;
    this.aliasStreams.clear();
    this.programmaticSync = 0;
    this.pendingMarket = Promise.resolve();
    this.cellLoads.clear();
    this.replayReads.clear();
  }

  destroy(): void {
    this.releaseWorkspace();
    this.container = undefined;
    this.panels.clear();
    this.secondary.clear();
    this.scriptingEngines.clear();
    this.events = {};
    this.snapshot = null;
    this.displayed = [];
    this.offline = false;
    this.streamState = undefined;
    this.replay = { ...initialReplay };
    this.lines = [];
    this.marks = [];
    this.linkDrawings = false;
    this.gridLayout = '1x1';
    this.themePreset = this.options.theme ?? 'dark';
    this.rendererMode = this.options.renderer ?? 'auto';
  }
}
