import './styles.css';
import {
  TradeCanvasAdapter, checkCanonicalSeries, type ChartWidget, type GridLayout,
  type StatusBarItemHandle, type StructureOverlayId, type ToolbarButtonHandle,
  type ToolbarDropdownHandle, type WidgetUIPreset,
} from '@tragent-janus/adapter-tradecanvas';
import {
  CanonicalIndicatorRequestSchema, JanusServiceError, TIMEFRAME_MS, formatMarketId,
  type ApplyMarketSnapshotPayload, type BarSnapshot, type CanonicalIndicatorRequest,
  type GetMarketAnalysisResponse, type IndicatorSeries, type IndicatorSpec, type LiveStreamState,
  type ReplayState,
} from '@tragent-janus/protocol';
import { BridgeClient } from './bridgeClient';
import { addOwnerDrawing, createCommandHandler } from './commands';
import { createFeedBridge } from './feedBridge';
import {
  CURATED_OFFLINE_SYMBOLS, CURATED_WATCHLISTS, drawingKey, fetchIndicators, fetchMarket,
  fetchMarketAnalysis, rewindCutoff, type MarketRequest,
} from './market';
import { el, renderAnalysis, renderDrawingList } from './panel';

const field = (id: string) => el<HTMLInputElement | HTMLSelectElement>(id);
const presets: WidgetUIPreset[] = ['graphite', 'modern', 'print', 'studio', 'terminal', 'capsule', 'desk'];
const layouts: GridLayout[] = ['1x1', '1x2', '2x1', '2x2', '1+2', '3x2', '3x3'];
const syncItems = [
  ['crosshair', '十字线联动'], ['symbol', '品种联动'], ['interval', '周期联动'],
  ['time', '时间轴联动'], ['drawings', '画线联动'],
] as const;
const overlays: [StructureOverlayId, string][] = [
  ['candlepatterns', 'K线形态'], ['fvg', 'FVG 失衡区'], ['orderblocks', '订单块 OB'],
  ['rsidiv', 'RSI 背离'], ['svp', '时段成交量分布 SVP'],
];
const streamLabels: Record<LiveStreamState, string> = {
  connected: '已连接', connecting: '连接中', reconnecting: '重新连接中',
  disconnected: '未连接', error: '连接异常',
};
const studies: [string, CanonicalIndicatorRequest][] = [
  ['Vegas', { kind: 'vegas' }], ['EMA20', { kind: 'ema', params: { period: 20 } }],
  ['BOLL', { kind: 'boll' }], ['VWAP', { kind: 'vwap' }],
  ['RSI14', { kind: 'rsi', params: { period: 14 } }], ['MACD', { kind: 'macd' }],
  ['ATR14', { kind: 'atr', params: { period: 14 } }],
];
const defaultLiveStudies: CanonicalIndicatorRequest[] = [
  { kind: 'vegas' },
  { kind: 'rsi', params: { period: 14 } },
];
let offline = true;
let connecting = false;
let revision = 0;
let activeKey = '';
let limit = 320;
let noticeTimer: number;
let selected: CanonicalIndicatorRequest[] = [];

let activeBarSub: (() => void) | null = null;
let streamState: LiveStreamState = 'disconnected';
let analysis: GetMarketAnalysisResponse | null = null;
let analysisRequest = 0;
let lastAnalysisMs = 0;
let updatingStudies = false;
let privateButton: ToolbarButtonHandle | null;
let replayMenu: ToolbarDropdownHandle | null;
let bridgeButton: ToolbarButtonHandle | null;
let snapshotItem: StatusBarItemHandle | null;

function savedPreset(): WidgetUIPreset {
  try {
    const saved = localStorage.getItem('janus:ui-preset');
    return presets.find(preset => preset === saved) ?? 'graphite';
  } catch { return 'graphite'; }
}

const bridge: BridgeClient = new BridgeClient(command => handleCommand(command), disconnected);
const adapter: TradeCanvasAdapter = new TradeCanvasAdapter({
  ui: savedPreset(),
  symbols: CURATED_OFFLINE_SYMBOLS,
  watchlist: {
    lists: CURATED_WATCHLISTS, activeList: 'binance-spot', persist: true,
    storageKey: 'janus:watchlists', quotes: true,
  },
  feedBridge: createFeedBridge(bridge, () => adapter.getReplayState().asOfMs),
  onUserMarketSelect: (market, timeframe) => run(() => loadMarket({
    market, timeframe, limit, indicators: selected, asOfMs: adapter.getReplayState().asOfMs,
  })),
  onChartCreated: installToolbarControls,
});
const handleCommand = createCommandHandler(adapter, applyCommand);

function notify(message: string) {
  const notice = el('notice');
  notice.textContent = message;
  notice.showPopover();
  clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => notice.hidePopover(), 4000);
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.name !== 'ZodError') return error.message;
  return '数据格式不正确，请检查输入';
}

async function run(task: () => Promise<unknown>): Promise<void> {
  try { await task(); }
  catch (error) { notify(errorText(error)); }
}

function label(spec: IndicatorSpec): string {
  const period = typeof spec.params.period === 'number' ? spec.params.period : '';
  return spec.kind.toUpperCase() + period;
}

function utc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19);
}

function matches(req: CanonicalIndicatorRequest, study: CanonicalIndicatorRequest): boolean {
  return req.kind === study.kind && (!study.params?.period || (req.params?.period ?? study.params.period) === study.params.period);
}

function persist() {
  if (activeKey) {
    try { localStorage.setItem(activeKey, adapter.exportDrawingStore()); }
    catch { notify('无法保存本地绘图，请导出 JSON 备份'); }
  }
  renderDrawingList(adapter);
}

function restore(key: string) {
  activeKey = '';
  try {
    const json = localStorage.getItem(key);
    if (json) adapter.importDrawingStore(json);
    else adapter.setDrawings([]);
  } catch {
    adapter.setDrawings([]);
    notify('本地绘图不可用，未导入');
  }
  activeKey = key;
}

function exportDrawings() {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([adapter.exportDrawingStore()], { type: 'application/json' }));
  link.download = activeKey.replace(/:/g, '-') + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function setUiPreset(preset: WidgetUIPreset) {
  if (!presets.includes(preset)) return;
  adapter.setUI(preset);
  try { localStorage.setItem('janus:ui-preset', preset); }
  catch { notify('无法保存外观预设'); }
}

async function copyVersion() {
  const version = adapter.getCurrentSnapshot()?.meta.snapshotVersion;
  if (!version) return;
  await navigator.clipboard.writeText(version);
  notify('已复制完整快照版本');
}

function installToolbarControls(widget: ChartWidget, index: number) {
  widget.addToolbarDropdown({
    id: 'janus-layout', side: 'left', icon: 'layoutGrid', label: '多图布局',
    items: () => [
      ...layouts.map(layout => ({
        label: layout, checked: adapter.getGridLayout() === layout,
        onSelect: () => adapter.setGridLayout(layout),
      })),
      ...syncItems.map(([key, label]) => ({
        label, checked: adapter.getGridSync()[key],
        onSelect: () => {
          const enabled = !adapter.getGridSync()[key];
          adapter.setGridSync({ [key]: enabled });
          if (enabled && key === 'drawings') notify('仅将主图的公开绘图同步到同品种副图');
        },
      })),
    ],
  });
  if (index !== 0) return;
  widget.addToolbarDropdown({
    id: 'janus-studies', side: 'left', text: '权威指标', label: '权威指标与结构叠加',
    items: () => [
      ...studies.map(([label, study]) => ({
        label, checked: selected.some(s => matches(s, study)),
        onSelect: () => run(() => toggleStudy(study)),
      })),
      ...overlays.map(([id, label]) => ({
        label, checked: adapter.getStructureOverlays().includes(id),
        onSelect: () => {
          const active = adapter.getStructureOverlays();
          adapter.setStructureOverlays(active.includes(id) ? active.filter(i => i !== id) : [...active, id]);
        },
      })),
    ],
  });
  replayMenu = widget.addToolbarDropdown({
    id: 'janus-replay', side: 'left', text: '回放', label: '防前视回放',
    items: () => [
      ...(adapter.getReplayState().active ? [
        { label: '后退 1 根', onSelect: () => run(() => stepReplay(-1)) },
        { label: '前进 1 根', onSelect: () => run(() => stepReplay(1)) },
        { label: '退出回放', onSelect: () => run(exitReplay) },
      ] : []),
      ...[12, 24, 50].map(n => ({
        label: `倒退 ${n} 根`,
        onSelect: () => {
          const snapshot = adapter.getCurrentSnapshot();
          const cutoff = snapshot && rewindCutoff(snapshot, n, adapter.getReplayState().asOfMs);
          if (cutoff != null) run(() => seekReplay(cutoff));
          else notify('当前快照的 K 线数量不足');
        },
      })),
      { label: '自定义截止时间…', onSelect: () => {
        const cutoff = adapter.getReplayState().asOfMs ?? adapter.getDisplayedBars().at(-25)?.closeMs;
        if (cutoff != null) field('cutoff').value = utc(Math.ceil(cutoff / 1000) * 1000);
        el('replay-popup').showPopover();
      } },
    ],
  });
  widget.addToolbarDropdown({
    id: 'janus-look', side: 'right', icon: 'palette', label: '外观预设',
    items: () => presets.map(preset => ({
      label: preset, checked: adapter.getUI() === preset, onSelect: () => setUiPreset(preset),
    })),
  });
  privateButton = widget.addToolbarButton({
    id: 'janus-private', side: 'right', toggle: true, text: '私密', label: '新绘图仅自己可见',
    onClick: () => {
      adapter.setDefaultOwnerPrivate(!adapter.getDefaultOwnerPrivate());
      privateButton?.setActive(adapter.getDefaultOwnerPrivate());
    },
  });
  bridgeButton = widget.addToolbarButton({
    id: 'janus-bridge', side: 'right', text: '离线', label: '本机桥连接设置',
    onClick: () => el('bridge').togglePopover(),
  });
  snapshotItem = widget.addStatusBarItem({
    id: 'janus-snapshot', side: 'right', text: '离线演示', label: '点击复制完整快照版本',
    onClick: () => run(copyVersion),
  });
}

function refreshMarket() {
  const meta = adapter.getCurrentSnapshot()?.meta;
  const { active, asOfMs } = adapter.getReplayState();
  const version = meta?.snapshotVersion.slice(0, 12) ?? '—';
  const status = active ? '回放' : offline ? '离线演示' : streamLabels[streamState];
  el('chart-host').dataset.stream = streamState;
  snapshotItem?.setText(offline && !active ? status : `${status} · ${version}`);
  el('stream-status').textContent = active ? '回放已暂停实时流' : streamLabels[streamState];
  el('stream-status').dataset.live = String(streamState === 'connected');
  el('stream-status').dataset.state = streamState;
  el('version').textContent = version;
  el('version').title = meta?.snapshotVersion ?? '';
  el('active-market').textContent = meta ? `${formatMarketId(meta.market)} · ${meta.timeframe}` : '—';
  if (meta) {
    const tail = meta.hasUnclosedTail && !active ? '未收盘' : '已收盘';
    const gaps = meta.gaps.length ? `${meta.gaps.length} 个缺口` : '无缺口';
    el('bar-status').textContent = `${adapter.getDisplayedBars().length} 根 · ${tail} · ${gaps}`;
  }
  el('active-studies').textContent = adapter.getActiveIndicators().map(label).join('、') || '无';
  if (replayMenu && asOfMs !== null) replayMenu.element.title = `回放至 ${utc(asOfMs)} UTC`;
}

function refresh() {
  const connected = bridge.isConnected();
  const status = connecting ? '连接中' : connected ? '已连接' : '未连接';
  bridgeButton?.setText(connected ? '已连接' : connecting ? '连接中' : '离线');
  el('connection').textContent = status;
  el('connection').dataset.live = String(connected);
  el('connect').hidden = connected;
  el('disconnect').hidden = !connected;
  el<HTMLButtonElement>('connect').disabled = connecting;
  field('bridge-url').disabled = field('token').disabled = connected || connecting;
  const { asOfMs } = adapter.getReplayState();
  replayMenu?.setText(asOfMs === null ? '回放' : '回放 ' + utc(asOfMs).slice(5, 16).replace('T', ' '));
  if (replayMenu && asOfMs === null) replayMenu.element.title = '防前视回放';
  field('renderer').value = adapter.getRendererMode();
  refreshMarket();
  renderDrawingList(adapter);
}

async function refreshAnalysis() {
  const meta = adapter.getCurrentSnapshot()?.meta;
  if (!meta || offline || !bridge.isConnected()) return;
  const request = ++analysisRequest;
  lastAnalysisMs = Date.now();
  try {
    const result = await fetchMarketAnalysis(bridge, meta.snapshotVersion);
    if (request !== analysisRequest || !result) return;
    if (drawingKey(result.meta) !== activeKey || result.meta.asOfMs !== adapter.getReplayState().asOfMs) return;
    analysis = result;
    renderAnalysis(analysis);
  } catch {
    if (request === analysisRequest && !analysis) renderAnalysis(null, '暂时无法获取结构分析');
  }
}

function resetAnalysis() {
  analysisRequest++;
  analysis = null;
  renderAnalysis(null, offline || !bridge.isConnected() ? '连接本机桥后查看结构分析' : '分析中…');
  void refreshAnalysis();
}

function setStreamState(state: LiveStreamState) {
  streamState = state;
  adapter.setStreamConnectionState(state);
  refreshMarket();
}

function stopLiveSubscription() {
  activeBarSub?.();
  activeBarSub = null;
}

function syncLiveSubscription() {
  stopLiveSubscription();
  const meta = adapter.getCurrentSnapshot()?.meta;
  if (!bridge.isConnected() || adapter.getReplayState().active || !meta || meta.asOfMs !== null || offline) {
    setStreamState('disconnected');
    return;
  }
  setStreamState('connecting');
  activeBarSub = bridge.subscribeBars({
    market: meta.market, timeframe: meta.timeframe, limit, indicators: selected,
  }, event => {
    if (adapter.getReplayState().active) return;
    if (event.type === 'stream_status') {
      setStreamState(event.state);
      return;
    }
    updatingStudies = true;
    try {
      if (!adapter.applyLiveBar(event)) return;
    } catch (error) {
      setStreamState('error');
      notify(errorText(error));
      return;
    } finally { updatingStudies = false; }
    refreshMarket();
    if (event.bar.closed || (!analysis && Date.now() - lastAnalysisMs >= 3000)) void refreshAnalysis();
  });
}

function apply(snapshot: BarSnapshot, series: IndicatorSeries[], demo: boolean, replay?: ReplayState) {
  checkCanonicalSeries(series, snapshot.meta.snapshotVersion);
  stopLiveSubscription();
  const key = drawingKey(snapshot.meta);
  const changed = activeKey !== key;
  if (changed || demo !== offline) {
    adapter.setPriceLines([]);
    adapter.setMarks([]);
  }
  if (changed) activeKey = '';
  offline = demo;
  updatingStudies = true;
  try {
    adapter.setSnapshot(snapshot, replay);
    if (changed) restore(key);
    adapter.setCanonicalIndicators(series);
    if (!demo) selected = series.map(s => CanonicalIndicatorRequestSchema.parse(s.spec));
  } finally { updatingStudies = false; }
  refresh();
  resetAnalysis();
  syncLiveSubscription();
}

// MCP set_market, replay_to and exit_replay all deliver a single validated snapshot.
function applyCommand({ snapshot, indicators, replay }: ApplyMarketSnapshotPayload) {
  if ((replay.snapshotVersion && replay.snapshotVersion !== snapshot.meta.snapshotVersion) ||
      replay.active !== (replay.asOfMs !== null) || replay.asOfMs !== snapshot.meta.asOfMs) {
    throw new JanusServiceError('INVALID_PARAMS', 'Replay state does not match snapshot', 400);
  }
  revision++;
  if (!replay.active) limit = Math.min(1500, snapshot.bars.length || limit);
  apply(snapshot, indicators, false, replay);
}

function currentMarket(): MarketRequest {
  const { market, timeframe } = adapter.getCurrentSnapshot()?.meta ?? {
    market: { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' }, timeframe: '1h',
  };
  return { market, timeframe, limit, indicators: selected };
}

async function loadMarket(req: MarketRequest) {
  const current = ++revision;
  // Stop before the first await. Queued live frames cannot race inspect_as_of.
  stopLiveSubscription();
  if (req.asOfMs != null) setStreamState('disconnected');
  try {
    const result = await fetchMarket(bridge, req);
    if (current !== revision) return;
    limit = req.limit ?? 200;
    apply(result.snapshot, result.indicators, result.offline);
    return result.snapshot.meta;
  } catch (error) {
    if (current !== revision) return;
    const prior = adapter.getCurrentSnapshot();
    if (prior) adapter.setSnapshot(prior, adapter.getReplayState());
    else syncLiveSubscription();
    throw error;
  }
}

async function toggleStudy(study: CanonicalIndicatorRequest) {
  const next = selected.some(s => matches(s, study))
    ? selected.filter(s => !matches(s, study)) : [...selected, study];
  const snapshot = adapter.getCurrentSnapshot();
  if (!bridge.isConnected() || offline || !snapshot) {
    selected = next;
    notify('已更新选择，连接本机桥后加载指标');
    return;
  }
  const current = ++revision;
  stopLiveSubscription();
  try {
    const series = await fetchIndicators(bridge, snapshot.meta.snapshotVersion, next);
    if (current !== revision) return;
    updatingStudies = true;
    adapter.setCanonicalIndicators(series);
    selected = series.map(s => CanonicalIndicatorRequestSchema.parse(s.spec));
  } finally {
    updatingStudies = false;
    if (current === revision) syncLiveSubscription();
  }
}

async function seekReplay(asOfMs: number) {
  if (!Number.isSafeInteger(asOfMs) || asOfMs < 0) throw new Error('请选择有效的截止时间');
  if (!bridge.isConnected() && !offline) {
    if (adapter.getCurrentSnapshot()?.meta.asOfMs != null) throw new Error('请重新连接本机桥以调整回放');
    adapter.replayTo(asOfMs);
    return;
  }
  await loadMarket({ ...currentMarket(), asOfMs });
}

async function exitReplay() {
  if (!bridge.isConnected() && !offline) {
    if (adapter.getCurrentSnapshot()?.meta.asOfMs != null) throw new Error('请重新连接本机桥以获取最新快照');
    adapter.exitReplay();
    return;
  }
  await loadMarket(currentMarket());
}

async function stepReplay(delta: number) {
  const meta = adapter.getCurrentSnapshot()?.meta;
  const { asOfMs } = adapter.getReplayState();
  if (!meta || asOfMs === null) return;
  const nextMs = Math.max(0, asOfMs + delta * TIMEFRAME_MS[meta.timeframe]);
  if (delta > 0 && nextMs >= (offline ? meta.generatedAtMs : Date.now())) await exitReplay();
  else await seekReplay(nextMs);
}

function disconnected() {
  revision++;
  stopLiveSubscription();
  setStreamState('disconnected');
  resetAnalysis();
  refresh();
  notify('本机桥已断开，保留当前快照');
}

async function connect() {
  const url = field('bridge-url').value.trim();
  const token = field('token').value;
  connecting = true;
  refresh();
  el('bridge-feedback').textContent = '';
  try {
    await bridge.connect(url, token);
    field('token').value = '';
    el('bridge').hidePopover();
    if (offline && selected.length === 0) selected = [...defaultLiveStudies];
    await loadMarket({ ...currentMarket(), asOfMs: adapter.getReplayState().asOfMs });
    adapter.refreshFeeds();
  } catch (error) {
    el('bridge-feedback').textContent = errorText(error);
    notify(errorText(error));
    if (!adapter.getCurrentSnapshot() && !bridge.isConnected()) await loadMarket(currentMarket());
  } finally {
    connecting = false;
    refresh();
  }
}

function wireControls() {
  el('bridge').onsubmit = event => {
    event.preventDefault();
    run(connect);
  };
  el('disconnect').onclick = () => {
    bridge.disconnect();
    el('bridge').hidePopover();
  };
  el('replay-popup').onsubmit = event => {
    event.preventDefault();
    const asOfMs = Date.parse(field('cutoff').value + 'Z');
    el('replay-popup').hidePopover();
    run(() => seekReplay(asOfMs));
  };
  el('export').onclick = exportDrawings;
  const input = el<HTMLInputElement>('file');
  el('import').onclick = () => input.click();
  input.onchange = () => run(async () => {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const json = await file.text();
    if ((adapter.getDrawings().length || adapter.getReplayState().active) &&
        !confirm('用导入的文件替换当前市场和周期的全部绘图？')) return;
    adapter.importDrawingStore(json);
    notify('已导入绘图');
  });
  el('copy').onclick = () => run(copyVersion);
  field('renderer').onchange = () => run(async () => {
    const mode = field('renderer').value === 'webgl' ? 'webgl' : 'canvas';
    const actual = await adapter.setRendererMode(mode);
    if (actual !== mode) notify('WebGL 2 不可用，已切换到 Canvas 2D');
    refresh();
  });
  adapter.getChart().on('rendererChange', ({ payload }) => { field('renderer').value = payload.renderer; });
  // A removal from the native legend must also remove the study from the next subscription.
  let queued = false;
  for (const event of ['indicatorAdd', 'indicatorRemove'] as const) {
    adapter.getChart().on(event, () => {
      if (queued || updatingStudies || offline) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        const next = adapter.getActiveIndicators().map(spec => CanonicalIndicatorRequestSchema.parse(spec));
        if (JSON.stringify(selected) === JSON.stringify(next)) return;
        selected = next;
        syncLiveSubscription();
      });
    });
  }
}

function getState() {
  const snapshot = adapter.getCurrentSnapshot();
  const bars = adapter.getDisplayedBars();
  return {
    offline, bridgeConnected: bridge.isConnected(), snapshot,
    snapshotVersion: snapshot?.meta.snapshotVersion, market: snapshot?.meta.market,
    timeframe: snapshot?.meta.timeframe, barCount: bars.length, bars,
    indicators: adapter.getActiveIndicators(), replay: adapter.getReplayState(),
    drawings: adapter.getDrawings(), priceLines: adapter.getPriceLines(), marks: adapter.getDisplayedMarks(),
    renderer: adapter.getRendererMode(), defaultOwnerPrivate: adapter.getDefaultOwnerPrivate(),
  };
}

const workbench = {
  adapter, getState, isBridgeConnected: () => bridge.isConnected(),
  addOwnerDrawing: (input: Parameters<typeof addOwnerDrawing>[1]) => addOwnerDrawing(adapter, input),
  loadMarket,
  getGridLayout: () => adapter.getGridLayout(),
  setGridLayout: (layout: GridLayout) => adapter.setGridLayout(layout),
  getStreamState: () => streamState,
  getAnalysis: () => analysis,
  getUiPreset: () => adapter.getUI(),
  setUiPreset,
};

declare global {
  interface Window { __JANUS_WORKBENCH__: typeof workbench }
}

async function start() {
  const url = new URL(window.location.href);
  const endpoint = url.searchParams.get('bridgeUrl');
  const token = url.searchParams.get('token');
  if (token !== null) {
    url.searchParams.delete('token');
    history.replaceState(null, '', url);
  }
  await adapter.mount(el('chart-host'), {
    onDrawingChange: persist,
    onReplayChange: () => {
      if (updatingStudies) return;
      refresh();
      resetAnalysis();
      syncLiveSubscription();
    },
  });
  wireControls();
  const panel = el('ai-panel');
  adapter.mountExternalPanel({ id: 'janus-ai', label: 'AI / 外部面板', element: panel, onShow: refresh });
  panel.hidden = false;
  field('bridge-url').value = endpoint ?? '';
  field('token').value = token ?? '';
  if (endpoint && token) await connect();
  else await loadMarket(currentMarket());
  window.__JANUS_WORKBENCH__ = workbench;
}

run(start);
