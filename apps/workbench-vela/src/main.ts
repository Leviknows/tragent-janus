import './styles.css';
import {
  VelaAdapter, VELA_LAYOUTS, VELA_THEME_PRESETS, checkCanonicalSeries,
  type Vela, type VelaGridLayout, type VelaGridSync, type VelaThemePreset,
} from '@tragent-janus/adapter-vela';
import {
  CanonicalIndicatorRequestSchema, JanusServiceError, TIMEFRAME_MS, formatMarketId, parseMarketId,
  type ApplyMarketSnapshotPayload, type BarSnapshot, type CanonicalIndicatorRequest,
  type GetMarketAnalysisResponse, type IndicatorSeries, type IndicatorSpec, type LiveStreamState,
  type MarketQuote, type MarketRef, type ReplayState, type SymbolCatalogEntry,
} from '@tragent-janus/protocol';
import { BridgeClient } from './bridgeClient';
import { addOwnerDrawing, createCommandHandler } from './commands';
import { createFeedBridge } from './feedBridge';
import { createIndicatorDialog, registerIndicatorsSlotOverride, type IndicatorDialogHandle } from './indicatorDialog';
import {
  CURATED_OFFLINE_SYMBOLS, drawingKey, fetchIndicators, fetchMarket,
  fetchMarketAnalysis, rewindCutoff, searchSymbolsBridge, type MarketRequest,
} from './market';
import { el, makeIconSvg } from './panel';
import { createSidePanels, type SidePanelsHandle } from './sidePanels';
import { createSymbolDialog, readSymbolFavorites, writeSymbolFavorites, type SymbolDialogHandle } from './symbolDialog';

const field = (id: string) => el<HTMLInputElement | HTMLSelectElement>(id);
const menu = el('janus-menu-popover');
const syncItems = [
  ['crosshair', '十字线联动'], ['symbol', '品种联动'], ['interval', '周期联动'],
  ['time', '时间轴联动'], ['drawings', '画线联动'],
] as const;
const streamLabels: Record<LiveStreamState, string> = {
  connected: '已连接', connecting: '连接中', reconnecting: '重新连接中',
  disconnected: '未连接', error: '连接异常',
};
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

let catalog: SymbolCatalogEntry[] = CURATED_OFFLINE_SYMBOLS.map(({ symbol, description, exchange, pricePrecision }) => ({
  marketId: symbol, market: parseMarketId(symbol), description: description ?? symbol,
  exchange: exchange ?? symbol, type: 'crypto', pricePrecision,
}));
const quotesMap = new Map<string, MarketQuote>();
let activeQuoteSub: (() => void) | null = null;
let symbolFavorites = readSymbolFavorites();
let symbolDialog: SymbolDialogHandle | undefined;
let indicatorDialog: IndicatorDialogHandle | undefined;
let sidePanels: SidePanelsHandle | undefined;
let unregisterIndicatorsOverride: (() => void) | undefined;
let unregisterPanels: (() => void) | undefined;
const wiredRoots = new WeakSet<HTMLElement>();

let activeBarSub: (() => void) | null = null;
let streamState: LiveStreamState = 'disconnected';
let analysis: GetMarketAnalysisResponse | null = null;
let analysisRequest = 0;
let lastAnalysisMs = 0;
let updatingStudies = false;

function savedPreset(): VelaThemePreset {
  try {
    const saved = localStorage.getItem('janus:vela-theme');
    return VELA_THEME_PRESETS.find(preset => preset === saved) ?? 'dark';
  } catch { return 'dark'; }
}

const bridge: BridgeClient = new BridgeClient(command => handleCommand(command), disconnected);
const adapter: VelaAdapter = new VelaAdapter({
  theme: savedPreset(),
  symbols: CURATED_OFFLINE_SYMBOLS,
  feedBridge: createFeedBridge(bridge, () => adapter.getReplayState().asOfMs),
  sidebar: {
    top: ['janus.watchlist', 'janus.analysis', 'janus.drawings', 'janus.ai'],
    bottom: ['objects', 'dataWindow'],
  },
  symbolMenuFromKey: false,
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

async function run(task: () => unknown): Promise<void> {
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
  sidePanels?.renderDrawings(adapter);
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

async function importDrawingsFile(file: File) {
  const json = await file.text();
  if ((adapter.getDrawings().length || adapter.getReplayState().active) &&
      !confirm('用导入的文件替换当前市场和周期的全部绘图？')) return;
  adapter.importDrawingStore(json);
  notify('已导入绘图');
}

function setDefaultPrivate(value: boolean) {
  adapter.setDefaultOwnerPrivate(value);
  refresh();
}

function setThemePreset(preset: VelaThemePreset) {
  if (!VELA_THEME_PRESETS.includes(preset)) return;
  adapter.setThemePreset(preset);
  try { localStorage.setItem('janus:vela-theme', preset); }
  catch { notify('无法保存外观预设'); }
}

async function copyVersion() {
  const version = adapter.getCurrentSnapshot()?.meta.snapshotVersion;
  if (!version) return;
  await navigator.clipboard.writeText(version);
  notify('已复制完整快照版本');
}

function menuItem(text: string, select: () => unknown, checked?: boolean, radio = false) {
  const item = document.createElement('button');
  item.type = 'button';
  item.autofocus = !menu.firstElementChild;
  item.textContent = text;
  item.role = checked === undefined ? 'menuitem' : radio ? 'menuitemradio' : 'menuitemcheckbox';
  if (checked !== undefined) item.setAttribute('aria-checked', String(checked));
  if (checked) item.append(icon(['M4 10l4 4 8-8']));
  item.onclick = () => {
    menu.hidePopover();
    void run(select);
  };
  menu.append(item);
}

function layoutMenu() {
  for (const layout of VELA_LAYOUTS) {
    menuItem(layout, () => adapter.setGridLayout(layout), adapter.getGridLayout() === layout, true);
  }
  menu.append(document.createElement('hr'));
  const sync = adapter.getGridSync();
  for (const [key, text] of syncItems) {
    menuItem(text, () => {
      adapter.setGridSync({ [key]: !sync[key] });
      if (key === 'drawings' && !sync[key]) notify('仅将主图的公开绘图同步到同品种副图');
    }, sync[key]);
  }
}

function replayMenu() {
  if (adapter.getReplayState().active) {
    menuItem('后退 1 根', () => stepReplay(-1));
    menuItem('前进 1 根', () => stepReplay(1));
    menuItem('退出回放', exitReplay);
    menu.append(document.createElement('hr'));
  }
  for (const count of [12, 24, 50]) {
    menuItem(`倒退 ${count} 根`, () => {
      const snapshot = adapter.getCurrentSnapshot();
      const cutoff = snapshot && rewindCutoff(snapshot, count, adapter.getReplayState().asOfMs);
      if (cutoff === null) return notify('当前快照的 K 线数量不足');
      return seekReplay(cutoff);
    });
  }
  menuItem('自定义截止时间…', () => {
    const cutoff = adapter.getReplayState().asOfMs ?? adapter.getDisplayedBars().at(-25)?.closeMs;
    field('cutoff').value = cutoff == null ? '' : utc(Math.ceil(cutoff / 1000) * 1000);
    el('replay-popup').showPopover();
  });
}

function themeMenu() {
  for (const preset of VELA_THEME_PRESETS) {
    menuItem(preset, () => setThemePreset(preset), adapter.getThemePreset() === preset, true);
  }
}

function icon(paths: string[]) {
  const svg = makeIconSvg(paths);
  svg.classList.add('vela-icon');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('stroke-linecap', 'round');
  return svg;
}

function actionButton(id: string, title: string, content: string | string[]) {
  const button = document.createElement('button');
  button.type = 'button';
  button.dataset.actionId = id;
  button.title = title;
  button.setAttribute('aria-label', title);
  if (typeof content === 'string') {
    button.className = 'vela-widget-action-left';
    button.textContent = content;
  } else {
    button.className = 'vela-widget-tool';
    button.append(icon(content));
  }
  return button;
}

function menuButton(id: string, title: string, content: string | string[], build: () => void) {
  const button = actionButton(id, title, content);
  button.setAttribute('aria-haspopup', 'menu');
  button.popoverTargetElement = menu;
  button.onclick = () => {
    // Let the browser toggle the current menu and restore focus on Escape.
    if (menu.matches(':popover-open')) {
      if (menu.dataset.trigger === id) return;
      menu.hidePopover();
    }
    menu.dataset.trigger = id;
    menu.setAttribute('aria-label', title);
    menu.replaceChildren();
    build();
    const { bottom, left, right } = button.getBoundingClientRect();
    menu.style.inset = left < innerWidth / 2
      ? `${bottom + 6}px auto auto ${Math.max(12, left)}px`
      : `${bottom + 6}px ${Math.max(12, innerWidth - right)}px auto auto`;
  };
  return button;
}

function isEditable(target: EventTarget | null) {
  return target instanceof HTMLElement && (target.matches('input, textarea, select') || target.isContentEditable);
}

function installToolbarControls(chart: Vela) {
  if (chart !== adapter.getChart()) return;
  const { root } = adapter.getWorkspace();
  if (wiredRoots.has(root)) return;
  const left = root.querySelector('.vela-widget-topbar .vela-widget-actions-left');
  const right = root.querySelector('.vela-widget-topbar .vela-topbar-right');
  if (!left || !right) throw new Error('Vela topbar unavailable');
  wiredRoots.add(root);
  root.addEventListener('click', event => {
    if (!(event.target instanceof Element) || !event.target.closest('.vela-widget-symbol, .vela-mb-symbol')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    symbolDialog?.open();
  }, true);
  root.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey ||
        !/^[\p{L}0]$/u.test(event.key) || isEditable(event.target) || isEditable(document.activeElement)) return;
    // Vela keeps closed dialogs mounted. Leave 1–9 to its timeframe entry.
    if (document.querySelector(':popover-open') ||
        [...document.querySelectorAll('[role="dialog"], dialog[open]')].some(dialog => dialog.checkVisibility())) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    symbolDialog?.open(event.key);
  }, true);

  // refreshActions() empties Vela's action slots. Siblings live exactly as long
  // as this workspace, including when a renderer change rebuilds the topbar.
  left.before(
    menuButton('janus.layout', '多图布局与联动', ['M3 3h14v14H3z', 'M10 3v14M3 10h14'], layoutMenu),
    menuButton('janus.replay', '防前视回放', '回放', replayMenu),
  );
  const privacy = actionButton('janus.private', '新绘图仅自己可见', ['M4 9h12v8H4z', 'M7 9V6a3 3 0 0 1 6 0v3']);
  privacy.onclick = () => setDefaultPrivate(!adapter.getDefaultOwnerPrivate());
  const connection = actionButton('janus.bridge', '本机桥连接设置', '离线');
  connection.popoverTargetElement = el('bridge');
  const snapshot = actionButton('janus.snapshot', '复制完整快照版本', '离线演示');
  snapshot.onclick = () => run(copyVersion);
  right.prepend(
    menuButton('janus.theme', '主题', ['M10 2a8 8 0 1 0 0 16a8 8 0 1 0 0-16z', 'M10 2v16'], themeMenu),
    privacy, connection, snapshot,
  );

  chart.on('indicator:added', () => {
    if (!updatingStudies) indicatorDialog?.sync();
  });
  chart.on('indicator:removed', () => {
    if (updatingStudies) return;
    // A legend removal must also change the primary's next live subscription.
    if (!offline) {
      const next = adapter.getActiveIndicators().map(spec => CanonicalIndicatorRequestSchema.parse(spec));
      if (JSON.stringify(selected) !== JSON.stringify(next)) {
        selected = next;
        syncLiveSubscription();
      }
    }
    indicatorDialog?.sync();
  });
}

function action(id: string) {
  return adapter.getWorkspace().root.querySelector<HTMLButtonElement>(`[data-action-id="${id}"]`)!;
}

function refreshMarket() {
  const meta = adapter.getCurrentSnapshot()?.meta;
  const { active, asOfMs } = adapter.getReplayState();
  const version = meta?.snapshotVersion.slice(0, 12) ?? '—';
  const status = active ? '回放' : offline ? '离线演示' : streamLabels[streamState];
  el('chart-host').dataset.stream = streamState;
  const snapshot = action('janus.snapshot');
  snapshot.textContent = offline && !active ? status : `${status} · ${version}`;
  snapshot.title = meta ? `复制快照版本 ${meta.snapshotVersion}` : '复制完整快照版本';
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
  const replay = action('janus.replay');
  replay.title = asOfMs === null ? '防前视回放' : `回放至 ${utc(asOfMs)} UTC`;
  replay.textContent = asOfMs === null ? '回放' : '回放 ' + utc(asOfMs).slice(5, 16).replace('T', ' ');
}

function refresh() {
  const connected = bridge.isConnected();
  const status = connecting ? '连接中' : connected ? '已连接' : '未连接';
  action('janus.bridge').textContent = connected ? '已连接' : connecting ? '连接中' : '离线';
  el('connection').textContent = status;
  el('connection').dataset.live = String(connected);
  el('connect').hidden = connected;
  el('disconnect').hidden = !connected;
  el<HTMLButtonElement>('connect').disabled = connecting;
  field('bridge-url').disabled = field('token').disabled = connected || connecting;
  const privacy = action('janus.private');
  const isPrivate = adapter.getDefaultOwnerPrivate();
  privacy.setAttribute('aria-pressed', String(isPrivate));
  privacy.dataset.active = isPrivate ? '1' : '';
  privacy.style.color = isPrivate ? 'var(--vela-accent)' : '';
  field('renderer').value = adapter.getRendererMode();
  refreshMarket();
  sidePanels?.renderDrawings(adapter);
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
    sidePanels?.renderAnalysis(analysis);
  } catch {
    if (request === analysisRequest && !analysis) sidePanels?.renderAnalysis(null, '暂时无法获取结构分析');
  }
}

function resetAnalysis() {
  analysisRequest++;
  analysis = null;
  sidePanels?.renderAnalysis(null, offline || !bridge.isConnected() ? '连接本机桥后查看结构分析' : '分析中…');
  void refreshAnalysis();
}

function setStreamState(state: LiveStreamState) {
  streamState = state;
  adapter.setStreamConnectionState(state);
  refreshMarket();
}

function updateFavorites(next: Set<string>) {
  writeSymbolFavorites(next);
  symbolFavorites = next;
  sidePanels?.renderWatchlist();
  // The picker reads favorites on open. A catalog refresh preserves its search and tab.
  if (symbolDialog?.isOpen()) symbolDialog.setCatalog(catalog);
}

function syncMarket(market: MarketRef) {
  sidePanels?.setActiveMarket(market);
  symbolDialog?.setCurrentMarket(market);
}

function publishCatalog() {
  sidePanels?.setCatalog(catalog);
  symbolDialog?.setCatalog(catalog);
}

async function refreshCatalog() {
  let entries: SymbolCatalogEntry[];
  try { entries = await searchSymbolsBridge(bridge, ''); }
  catch { return; } // Keep the existing catalog if the bridge cannot supply one.
  if (!bridge.isConnected() || !entries.length) return;
  clearQuotes();
  catalog = entries;
  publishCatalog();
  syncQuoteSubscription();
}

function stopQuoteSubscription() {
  activeQuoteSub?.();
  activeQuoteSub = null;
}

function publishQuotes() {
  sidePanels?.setQuotes(quotesMap);
  symbolDialog?.setQuotes(quotesMap);
}

function clearQuotes() {
  stopQuoteSubscription();
  quotesMap.clear();
  publishQuotes();
}

function syncQuoteSubscription() {
  const replayActive = adapter.getReplayState().active || adapter.getCurrentSnapshot()?.meta.asOfMs != null;
  const mode = { offline, replayActive };
  sidePanels?.setMarketMode(mode);
  symbolDialog?.setMarketMode(mode);
  if (!bridge.isConnected() || offline || replayActive) {
    clearQuotes();
    return;
  }

  stopQuoteSubscription();
  const markets = catalog.map(entry => entry.market);
  const stops: (() => void)[] = [];
  for (let i = 0; i < markets.length; i += 64) {
    const batch = markets.slice(i, i + 64);
    stops.push(bridge.subscribeQuotes({ markets: batch }, quotes => {
      if (offline || adapter.getReplayState().active || adapter.getCurrentSnapshot()?.meta.asOfMs != null) return;
      for (const quote of quotes) quotesMap.set(quote.marketId, quote);
      publishQuotes();
    }));
  }
  activeQuoteSub = () => stops.forEach(stop => stop());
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
    adapter.setSnapshot(snapshot, replay, offline);
    if (changed) restore(key);
    adapter.setCanonicalIndicators(series);
    if (!demo) selected = series.map(s => CanonicalIndicatorRequestSchema.parse(s.spec));
  } finally { updatingStudies = false; }
  syncMarket(snapshot.meta.market);
  syncQuoteSubscription();
  indicatorDialog?.sync();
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

function selectMarket(market: MarketRef) {
  return run(() => loadMarket({ ...currentMarket(), market, asOfMs: adapter.getReplayState().asOfMs }));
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
    if (prior) adapter.setSnapshot(prior, adapter.getReplayState(), offline);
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
  syncQuoteSubscription();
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
    void refreshCatalog();
    if (offline && selected.length === 0) selected = [...defaultLiveStudies];
    // setSnapshot refreshes all cells on the first switch from offline to live.
    const reconnecting = !offline;
    const loaded = await loadMarket({ ...currentMarket(), asOfMs: adapter.getReplayState().asOfMs });
    if (loaded && reconnecting) adapter.refreshFeeds();
  } catch (error) {
    // Never expose a demo snapshot through a paired bridge after a failed initial read.
    if (offline && bridge.isConnected()) bridge.disconnect();
    el('bridge-feedback').textContent = errorText(error);
    notify(errorText(error));
  } finally {
    connecting = false;
    refresh();
  }
}

function wireControls() {
  menu.role = 'menu';
  menu.onkeydown = event => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = [...menu.querySelectorAll('button')];
    const index = items.findIndex(item => item === document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : index + (event.key === 'ArrowDown' ? 1 : -1);
    items.at(next % items.length)?.focus();
  };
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
  el('copy').onclick = () => run(copyVersion);
  const renderer = field('renderer');
  renderer.onchange = () => run(async () => {
    const mode = renderer.value === 'webgl' ? 'webgl' : 'canvas';
    renderer.disabled = true;
    try {
      const actual = await adapter.setRendererMode(mode);
      if (actual !== mode) notify('WebGL 2 不可用，已切换到 Canvas 2D');
    } finally {
      renderer.disabled = false;
      refresh();
    }
  });
}

function openAiPanel() {
  adapter.openExternalPanel('janus.ai', true);
  refresh();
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
    theme: adapter.getThemePreset(),
  };
}

const workbench = {
  adapter, getState, isBridgeConnected: () => bridge.isConnected(),
  addOwnerDrawing: (input: Parameters<typeof addOwnerDrawing>[1]) => addOwnerDrawing(adapter, input),
  loadMarket,
  getGridLayout: () => adapter.getGridLayout(),
  setGridLayout: (layout: VelaGridLayout) => adapter.setGridLayout(layout),
  setGridSync: (patch: Partial<VelaGridSync>) => adapter.setGridSync(patch),
  getStreamState: () => streamState,
  getAnalysis: () => analysis,
  getThemePreset: () => adapter.getThemePreset(),
  setThemePreset, openAiPanel,
  openSymbolSearch: (seed?: string) => symbolDialog?.open(seed),
  openIndicators: () => indicatorDialog?.open(),
  openPanel: (id: string, open = true) => adapter.openExternalPanel(id, open),
  getQuotes: () => [...quotesMap.values()],
  getCatalog: () => [...catalog],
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
    history.replaceState(history.state, '', url);
  }
  unregisterIndicatorsOverride = registerIndicatorsSlotOverride(() => indicatorDialog?.open());
  await adapter.mount(el('chart-host'), {
    onDrawingChange: persist,
    onReplayChange: () => {
      if (updatingStudies) return;
      syncQuoteSubscription();
      refresh();
      resetAnalysis();
      syncLiveSubscription();
    },
  });
  wireControls();
  const getHost = () => adapter.getWorkspace().root;
  const getFavorites = () => symbolFavorites;
  sidePanels = createSidePanels({
    aiPanelElement: el('ai-panel'),
    onSelectMarket: selectMarket,
    getFavorites, onFavoritesChange: updateFavorites,
    onToggleDefaultPrivate: setDefaultPrivate,
    onExportDrawings: () => run(exportDrawings),
    onImportDrawings: file => run(() => importDrawingsFile(file)),
    onOpenSymbolSearch: () => symbolDialog?.open(),
  });
  el('ai-panel').hidden = false;
  unregisterPanels = sidePanels.mountAll(adapter);
  symbolDialog = createSymbolDialog({
    getHost, onSelect: selectMarket, getFavorites, onFavoritesChange: updateFavorites,
  });
  indicatorDialog = createIndicatorDialog({
    getAdapter: () => adapter, getHost,
    getSelectedCanonical: () => selected,
    toggleCanonical: async study => {
      await toggleStudy(study);
      refreshMarket();
      indicatorDialog?.sync();
    },
    onNativeChanged: () => {
      refreshMarket();
      indicatorDialog?.sync();
    },
  });
  publishCatalog();
  syncMarket(currentMarket().market);
  syncQuoteSubscription();
  field('bridge-url').value = endpoint ?? '';
  field('token').value = token ?? '';
  if (endpoint && token) await connect();
  if (!adapter.getCurrentSnapshot()) await loadMarket(currentMarket());
  await adapter.whenReady();
  window.__JANUS_WORKBENCH__ = workbench;
}

window.addEventListener('pagehide', event => {
  if (event.persisted) return;
  stopLiveSubscription();
  stopQuoteSubscription();
  symbolDialog?.destroy();
  indicatorDialog?.destroy();
  unregisterPanels?.();
  unregisterIndicatorsOverride?.();
});

run(start);
