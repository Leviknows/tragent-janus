import './styles.css';
import './toolbar.css';
import { replaceStudies } from './studyTemplates';
import { pickReplay } from './replayPicker';
import { installTimeframeSearch } from './timeframeSearch';
import { bindCellDrawings } from './cellDrawings';
import { createDrawingStorage, openDrawingDocument } from './drawingDocuments';
import { installDrawingFlyout } from './drawingFlyout';
import { enhanceLayoutPicker } from './layoutPicker';
import { moveMenuFocus } from './menuNavigation';
import { createResearchDesk } from './researchDesk';
import { beginMarketChange, viewportInsights } from './reviewContext';
import { restorePreferences } from './workspaceExtras';
import { createReviewPanel } from './reviewPanel';
import { createPineEditor } from './pineEditor';
import {
  VelaAdapter, registerDrawingAction, VELA_THEME_PRESETS, checkCanonicalSeries, registerIcon, registerWidgetAction,
  type Vela, type VelaGridLayout, type VelaGridSync, type VelaThemePreset,
} from '@tragent-janus/adapter-vela';
import {
  CanonicalIndicatorRequestSchema, JanusServiceError, SymbolCatalogEntrySchema, shiftBar, formatMarketId, parseMarketId,
  type ApplyMarketSnapshotPayload, type BarSnapshot, type CanonicalIndicatorRequest,
  type DrawingIR, type GetMarketAnalysisResponse, type IndicatorSeries, type IndicatorSpec, type LiveStreamState,
  type MarketRef, type ReplayState, type SymbolCatalogEntry,
} from '@tragent-janus/protocol';
import { createQuoteFeed } from './quoteFeed';
import { createReplayControls } from './replayControls';
import { createHubFeed, type MarketMode } from './hubFeed';
import { createMarketHub } from './marketHub';
import { createOrderBook } from './orderBook';
import { createAlerts, createWorkspaces } from './toolPanels';
import { createTradeFlow } from './tradeFlow';
import { createTpo } from './tpo';
import { readList, type WorkspacePreset } from './localTools';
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
let drawingDocument: ReturnType<typeof openDrawingDocument> | undefined;
const drawingStorage = createDrawingStorage(() => localStorage, () => notify('浏览器存储不可用，画线仅在本页暂存，请导出备份'));
let limit = 320;
let noticeTimer: number;
let selected: CanonicalIndicatorRequest[] = [];

let catalog: SymbolCatalogEntry[] = CURATED_OFFLINE_SYMBOLS.map(({ symbol, description, exchange, pricePrecision }) => ({
  marketId: symbol, market: parseMarketId(symbol), description: description ?? symbol,
  exchange: exchange ?? symbol, type: 'crypto', pricePrecision,
}));
const extraKey = 'janus:vela-recent:v1';
const extraLimit = 8;
const extraEntries = readList(extraKey, SymbolCatalogEntrySchema, extraLimit)
  .filter(entry => entry.marketId === formatMarketId(entry.market) && /^[A-Z0-9_-]{1,64}$/.test(entry.market.symbol));
let bridgeCatalog: SymbolCatalogEntry[] = [];
let symbolFavorites = readSymbolFavorites();
let symbolDialog: SymbolDialogHandle | undefined;
let indicatorDialog: IndicatorDialogHandle | undefined;
let sidePanels: SidePanelsHandle | undefined;
let unregisterIndicatorsOverride: (() => void) | undefined;
let hub: ReturnType<typeof createMarketHub> | undefined;
let flow: ReturnType<typeof createTradeFlow> | undefined;
let tpo: ReturnType<typeof createTpo> | undefined;
let orderBook: ReturnType<typeof createOrderBook> | undefined;
let unregisterActions: (() => void)[] = [];
let desk: ReturnType<typeof createResearchDesk> | undefined;
let review: ReturnType<typeof createReviewPanel> | undefined;
let pine: ReturnType<typeof createPineEditor> | undefined;
let playback: ReturnType<typeof createReplayControls> | undefined;
let alerts: ReturnType<typeof createAlerts> | undefined;
let spaces: ReturnType<typeof createWorkspaces> | undefined;
let unregisterPanels: (() => void) | undefined;
let wiredRoot: HTMLElement | undefined;
let releaseToolbar: (() => void) | undefined;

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

const bridge: BridgeClient = new BridgeClient(async command => {
  if (command.command === 'get_review_state') return review?.state(command.payload);
  if (command.command === 'stage_review_drawing') return review?.stage(command.payload);
  if (command.command === 'get_chart_question') return review?.read() ?? { question: null };
  if (command.command === 'reply_to_chart_question') {
    if (!review) throw new JanusServiceError('NOT_FOUND', 'No chart question', 404);
    return review.reply(command.payload);
  }
  if (review && adapter.getCurrentSnapshot() && review.state().questionId) throw new JanusServiceError('PRIVACY_VIOLATION', 'Use the frozen review context', 403);
  if (command.command === 'get_viewport_snapshot' && (command.payload as {includeInsights?:boolean})?.includeInsights) {
    const insights = await viewportInsights(adapter, bridge);
    if (review?.state().questionId) throw new JanusServiceError('PRIVACY_VIOLATION', 'Review already started', 403);
    const result = await handleCommand(command);
    if (!result || !('viewport' in result) || result.viewport.snapshotVersion !== adapter.getCurrentSnapshot()?.meta.snapshotVersion)
      throw new JanusServiceError('UPSTREAM_ERROR', 'Snapshot changed during read. Retry.', 409);
    return { ...result, insights };
  }
  return handleCommand(command);
}, disconnected);
const adapter: VelaAdapter = new VelaAdapter({
  theme: savedPreset(),
  symbols: CURATED_OFFLINE_SYMBOLS,
  feedBridge: createFeedBridge(bridge, () => adapter.getReplayState().asOfMs),
  sidebar: {
    top: ['janus.watchlist', 'janus.alerts', 'janus.depth', 'janus.flow', 'janus.tpo', 'janus.analysis', 'janus.drawings', 'janus.spaces', 'janus.ai'],
    bottom: ['objects', 'dataWindow'],
  },
  topbar: {
    left: ['symbol', 'compare', 'timeframes', 'style', 'layout', 'indicators', 'janus.favoriteIndicators', 'undo-redo', 'actions'],
  },
  symbolMenuFromKey: false,
  onUserMarketSelect: (market, timeframe) => run(() => loadMarket({
    market, timeframe, limit, indicators: selected, asOfMs: adapter.getReplayState().asOfMs,
  })),
  onChartCreated: installToolbarControls,
});
const handleCommand = createCommandHandler(adapter, applyCommand);

function getMode(): MarketMode {
  if (adapter.getReplayState().active || adapter.getCurrentSnapshot()?.meta.asOfMs != null) return 'replay';
  if (offline) return 'offline';
  return bridge.isConnected() ? 'live' : 'disconnected';
}
const getCutoff = () => adapter.getReplayState().asOfMs ?? adapter.getCurrentSnapshot()?.meta.asOfMs ?? null;
const hubFeed = createHubFeed(bridge, getMode, getCutoff, () => offline);
const quoteFeed = createQuoteFeed({
  bridge, live: () => getMode() === 'live', publish: publishQuotes,
  onQuote: (before, after) => alerts?.onQuote(before, after),
  onExpiry: () => alerts?.refresh(),
});
const quotesMap = quoteFeed.quotes;

function syncAlerts() {
  quoteFeed.sync(catalog, alerts?.activeMarkets() ?? [], symbolFavorites);
}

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

function persist(items: DrawingIR[]) {
  review?.refresh();
  if (activeKey) {
    try {
      if (!drawingDocument) throw Error('No writable document');
      if (!drawingDocument.save(items)) {
        restore(activeKey);
        notify('另一页面已更新画线，本次修改未保存，已载入最新版本');
      }
    } catch { notify('无法保存本地绘图，请导出 JSON 备份'); }
  }
  sidePanels?.renderDrawings(adapter);
}

function restore(key: string) {
  const meta = adapter.getCurrentSnapshot()?.meta;
  if (!meta) return;
  activeKey = '';
  drawingDocument = undefined;
  try {
    const doc = openDrawingDocument(drawingStorage, meta.market, meta.timeframe, offline);
    adapter.setDrawings(doc.items);
    drawingDocument = doc;
  } catch {
    adapter.setDrawings([]);
    notify('本地绘图不可用，已暂停自动保存');
  }
  activeKey = key;
}

window.addEventListener('storage', event => {
  if (!activeKey || !drawingDocument || (event.key !== null && event.key !== drawingDocument.key)) return;
  if (drawingDocument.stale()) restore(activeKey);
});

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
      !confirm('替换本品种跨周期共享的主图画线，以及当前周期的其他绘图？')) return;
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

let cancelPick: (() => void) | undefined;

function replayMenu() {
  menuItem('点选 K 线开始回放', () => {
    playback?.pause();
    cancelPick?.();
    cancelPick = pickReplay(adapter, ms => void run(() => seekReplay(ms)));
  });
  if (adapter.getReplayState().active) {
    menuItem('后退 1 根', () => playback?.manual(-1));
    menuItem('前进 1 根', () => playback?.manual(1));
    menuItem('退出回放', () => playback?.manual(0));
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

function askDrawing(id: string, primary = true) {
  if (primary) {
    const ws = adapter.getWorkspace();
    const cell = ws.cells().find(c => c.chart === adapter.getChart());
    if (cell && ws.active !== cell) ws.setActiveCell(cell.id);
  }
  openAiPanel();
  review?.ask(id);
}

function installActions() {
  registerIcon('janus-code', new XMLSerializer().serializeToString(icon([
    'M6 5 1 10 6 15M14 5 19 10 14 15M12 3 8 17',
  ])));
  registerIcon('janus-star', new XMLSerializer().serializeToString(icon([
    'M10 2l2.4 5 5.6.8-4 4 .95 5.5L10 14.7 5.05 17.3 6 11.8l-4-4L7.6 7z',
  ])));
  registerIcon('janus-hub', new XMLSerializer().serializeToString(icon([
    'M2 3h7v8H2zM12 3h6v4h-6zM12 10h6v7h-6zM2 14h7v3H2z',
  ])));
  return [
    registerWidgetAction({
      id: 'janus.favoriteIndicators', target: 'topbar', label: '收藏的指标', icon: 'janus-star',
      align: 'left', iconOnly: true, mobile: 'menu', run: () => indicatorDialog?.open(true),
    }),
    registerDrawingAction({
      id: 'janus.ask-line', icon: 'janus-ai', label: '问 AI',
      surfaces: ['toolbar', 'menu', 'settings'],
      run: ({ chart }, drawing) => {
        const primary = chart === adapter.getChart();
        const id = primary ? adapter.primaryDrawingId(drawing.id) : drawing.id;
        if (!id || id.startsWith('janus-public:')) return notify('请在原图格选择公开画线');
        askDrawing(id, primary);
      },
    }),
    registerDrawingAction({
      id: 'janus.turn', icon: 'janus-ai', label: '定位分析对话', surfaces: ['menu', 'settings'],
      when: d => {
        if (!adapter.getCurrentSnapshot()) return false;
        const id = adapter.primaryDrawingId(d.id);
        return !!adapter.getDrawings().find(item => item.id === id)?.meta.tag?.startsWith('review:');
      },
      run: (_, d) => {
        const item = adapter.getDrawings().find(i => i.id === adapter.primaryDrawingId(d.id));
        if (item?.meta.tag) { openAiPanel(); review?.locate(item.meta.tag.slice(7)); }
      },
    }),
    registerDrawingAction({
      id: 'janus.alert-line', icon: 'bell', label: '根据画线创建提醒',
      surfaces: ['toolbar', 'menu', 'settings'],
      when: d => ['hline', 'hray', 'trendline', 'extendedline', 'ray'].includes(d.type),
      run: ({ chart }, drawing) => {
        const id = chart === adapter.getChart() && adapter.primaryDrawingId(drawing.id);
        if (!id || !alerts || getMode() !== 'live') return notify('请在已连接的实时主图选择画线');
        adapter.openExternalPanel('janus.alerts', true);
        alerts.fromLine(id);
      },
    }),
    registerWidgetAction({
      id: 'janus.pine', target: 'topbar', label: 'Pine 编辑器', icon: 'janus-code', align: 'right',
      mobile: 'menu', run: () => pine?.toggle(),
    }),
    registerWidgetAction({
      id: 'janus.hub', target: 'topbar', label: '行情 Hub', icon: 'janus-hub', align: 'left',
      mobile: 'bar', run: () => hub?.open(),
    }),
    registerWidgetAction({
      id: 'janus.tools', target: 'topbar', label: '回放与工作台设置', align: 'right', mobile: 'menu',
      run: () => {
        menu.replaceChildren();
        menu.setAttribute('aria-label', '回放与工作台设置');
        menu.dataset.trigger = 'janus.tools';
        menu.style.inset = 'auto 12px 52px auto';
        replayMenu();
        menu.append(document.createElement('hr'));
        menuItem('本机桥连接设置', () => el('bridge').showPopover());
        themeMenu();
        menu.showPopover();
      },
    }),
  ];
}

const cellDocuments = new Map<string, ReturnType<typeof bindCellDrawings>>();
function installToolbarControls(chart: Vela, id: string) {
  const ws = adapter.getWorkspace();
  const { root } = ws;
  // After restoring a grid, the first cell mounted may be a secondary.
  if (wiredRoot !== root) {
    releaseToolbar?.();
    releaseToolbar = undefined;
    wiredRoot = root;
  }
  if (chart !== adapter.getChart()) {
    cellDocuments.get(id)?.dispose();
    cellDocuments.set(id, bindCellDrawings(adapter, id, chart, drawingStorage, () => offline, notify));
    return;
  }
  if (releaseToolbar) return;
  const left = root.querySelector('.vela-widget-topbar .vela-widget-actions-left');
  const right = root.querySelector('.vela-widget-topbar .vela-topbar-right');
  if (!left || !right) throw new Error('Vela topbar unavailable');
  const stopCell = ws.on('cell:destroyed', ({ id }) => {
    cellDocuments.get(id)?.dispose();
    cellDocuments.delete(id);
  });
  const stopLayouts = enhanceLayoutPicker(adapter, notify);
  const stopDrawing = installDrawingFlyout(adapter.getWorkspace());
  const stopSearch = installTimeframeSearch(root);
  releaseToolbar = () => {
    cancelPick?.();
    stopLayouts();
    stopCell();
    stopDrawing();
    stopSearch();
    for (const doc of cellDocuments.values()) doc.dispose();
    cellDocuments.clear();
  };
  root.addEventListener('click', event => {
    if (!(event.target instanceof Element) || !event.target.closest('.vela-widget-symbol, .vela-mb-symbol')) return;
    if (adapter.getWorkspace().chart !== adapter.getChart() && getMode() === 'live') return;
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
  const templates = menuButton('janus.templates', '常用指标模板', ['M3 3h14v5H3zM3 12h14v5H3z'], () => {
    for (const item of spaces?.pinned() ?? []) menuItem(item.name, () => spaces?.applyStudy(item));
  });
  templates.hidden = !spaces?.pinned().length;
  left.before(
    templates, menuButton('janus.replay', '防前视回放', '回放', replayMenu),
  );
  const privacy = actionButton('janus.private', '主图新绘图仅自己可见', ['M4 9h12v8H4z', 'M7 9V6a3 3 0 0 1 6 0v3']);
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
  if (adapter.getCurrentSnapshot()) desk?.refresh();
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
  review?.refresh();
  pine?.refresh();
  const connected = bridge.isConnected();
  const status = connecting ? '连接中' : connected ? '已连接' : '未连接';
  action('janus.bridge').textContent = connected ? '本机桥' : connecting ? '连接中' : '离线';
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
  if (getMode() === 'live') syncAlerts();
  sidePanels?.renderWatchlist();
  hub?.refresh();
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
  hub?.refresh();
}

async function refreshCatalog() {
  let entries: SymbolCatalogEntry[];
  try { entries = await searchSymbolsBridge(bridge, ''); }
  catch { return; } // Keep the existing catalog if the bridge cannot supply one.
  if (!bridge.isConnected() || !entries.length) return;
  bridgeCatalog = entries;
  if (!offline) {
    rebuildCatalog();
    syncQuoteSubscription();
  }
}

// Keep the public feed bounded. A typed candidate only joins it after a successful chart read.
function rebuildCatalog() {
  const entries = new Map(bridgeCatalog.map(entry => [entry.marketId, entry]));
  for (const entry of extraEntries) if (!entries.has(entry.marketId)) entries.set(entry.marketId, entry);
  catalog = [...entries.values()];
  publishCatalog();
}

function rememberMarket(market: MarketRef) {
  const marketId = formatMarketId(market);
  if (!bridgeCatalog.length || bridgeCatalog.some(entry => entry.marketId === marketId)) return;
  const existing = extraEntries.findIndex(entry => entry.marketId === marketId);
  if (existing === 0) return;
  if (existing > 0) extraEntries.splice(existing, 1);
  extraEntries.unshift({
    market, marketId, type: 'crypto', exchange: market.venue === 'okx' ? 'OKX' : 'Binance',
    description: market.symbol + (market.marketType === 'perp' ? ' · Perpetual' : ' · Spot'),
  });
  if (extraEntries.length > extraLimit) {
    const candidate = extraEntries.findLastIndex(entry => !symbolFavorites.has(entry.marketId));
    extraEntries.splice(candidate > 0 ? candidate : extraLimit, 1);
  }
  try { localStorage.setItem(extraKey, JSON.stringify(extraEntries)); } catch { /* Session only. */ }
  if (existing < 0) rebuildCatalog();
}

function publishQuotes() {
  sidePanels?.setQuotes(quotesMap);
  symbolDialog?.setQuotes(quotesMap);
  if (getMode() !== 'offline') hub?.setQuotes(quotesMap);
}

function syncQuoteSubscription() {
  const replayActive = adapter.getReplayState().active || adapter.getCurrentSnapshot()?.meta.asOfMs != null;
  const mode = { offline, replayActive, disconnected: getMode() === 'disconnected' };
  sidePanels?.setMarketMode(mode);
  symbolDialog?.setMarketMode(mode);
  const state = getMode();
  if (state !== 'live') {
    hubFeed.reset();
    quoteFeed.clear();
  }
  if (state === 'replay') {
    el('notice').hidePopover();
    el('notice').textContent = '';
  }
  hub?.refresh();
  orderBook?.refresh();
  flow?.refresh();
  tpo?.refresh();
  alerts?.refresh();
  spaces?.refresh();
  playback?.render();
  if (state === 'offline' && adapter.getCurrentSnapshot()) {
    void hubFeed.demoQuotes(catalog).then(quotes => {
      if (quotes) hub?.setQuotes(quotes);
    }).catch(() => notify('演示行情暂不可用'));
  }
  if (state === 'live') syncAlerts();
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
    desk?.onLiveBar(event);
    if (event.bar.closed) tpo?.refresh();
    if (event.bar.closed || (!analysis && Date.now() - lastAnalysisMs >= 3000)) void refreshAnalysis();
  });
}

function apply(snapshot: BarSnapshot, series: IndicatorSeries[], demo: boolean, replay?: ReplayState) {
  checkCanonicalSeries(series, snapshot.meta.snapshotVersion);
  cancelPick?.();
  stopLiveSubscription();
  const key = drawingKey(snapshot.meta);
  const changed = activeKey !== key || demo !== offline;
  if (changed) {
    adapter.setPriceLines([]);
    adapter.setMarks([]);
  }
  if (changed) activeKey = '';
  const sourceChanged = offline !== demo;
  if (changed || sourceChanged || snapshot.meta.asOfMs !== adapter.getCurrentSnapshot()?.meta.asOfMs) {
    review?.reset();
    pine?.reset();
  }
  offline = demo;
  updatingStudies = true;
  try {
    adapter.setSnapshot(snapshot, replay, offline);
    if (changed) restore(key);
    adapter.setCanonicalIndicators(series);
    if (!demo) selected = series.map(s => CanonicalIndicatorRequestSchema.parse(s.spec));
  } finally { updatingStudies = false; }
  if (!demo) {
    if (sourceChanged && bridgeCatalog.length) rebuildCatalog();
    if (snapshot.bars.length && snapshot.meta.asOfMs === null) rememberMarket(snapshot.meta.market);
  }
  void adapter.whenReady().then(() => { review?.refresh(); desk?.refresh(); }).catch(() => {});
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
  playback?.pause();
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

async function loadMarket(req: MarketRequest, stepping = false) {
  if (!stepping) playback?.pause();
  const current = ++revision;
  const endChange = beginMarketChange(adapter, current);
  review?.reset();
  desk?.refresh();
  // Stop before the first await. Queued live frames cannot race inspect_as_of.
  stopLiveSubscription();
  if (req.asOfMs != null) setStreamState('disconnected');
  try {
    const result = await fetchMarket(bridge, req, offline);
    if (current !== revision) return;
    if (!result.offline && req.asOfMs == null && !result.snapshot.bars.length &&
        !catalog.some(item => item.marketId === formatMarketId(req.market))) {
      throw new Error('没有该品种的 K 线，已保留当前图表');
    }
    limit = req.limit ?? 200;
    apply(result.snapshot, result.indicators, result.offline);
    return result.snapshot.meta;
  } catch (error) {
    if (current !== revision) return;
    adapter.restorePrimaryMarket();
    syncLiveSubscription();
    throw error;
  } finally {
    endChange();
    review?.refresh();
    desk?.refresh();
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

async function seekReplay(asOfMs: number, stepping = false) {
  if (!Number.isSafeInteger(asOfMs) || asOfMs < 0 || asOfMs > 8.64e15) throw new Error('请选择有效的截止时间');
  if (!bridge.isConnected() && !offline) {
    if (adapter.getCurrentSnapshot()?.meta.asOfMs != null) throw new Error('请重新连接本机桥以调整回放');
    adapter.replayTo(asOfMs);
    return;
  }
  await loadMarket({ ...currentMarket(), asOfMs }, stepping);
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
  const nextMs = Math.max(0, shiftBar(asOfMs, meta.timeframe, delta));
  if (delta > 0 && nextMs >= (offline ? meta.generatedAtMs : Date.now())) await exitReplay();
  else await seekReplay(nextMs, true);
}

function disconnected() {
  review?.disconnect();
  pine?.reset();
  adapter.clearComparisons();
  playback?.pause();
  revision++;
  stopLiveSubscription();
  // The revision guard also cancels the rollback of any pending native switch.
  adapter.restorePrimaryMarket();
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
    if (loaded) void review?.connect();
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

async function restoreWorkspace(preset: WorkspacePreset, studiesOnly = false) {
  if (studiesOnly) {
    const chart = adapter.getWorkspace().chart;
    const primary = chart === adapter.getChart();
    const request = revision;
    const available = await chart.availableNativeIndicators();
    const allowed = new Set(available.filter(item => item.supported && !item.type.startsWith('janus.')).map(item => item.type));
    if (revision !== request || chart !== adapter.getWorkspace().chart) return;
    const version = adapter.getCurrentSnapshot()?.meta.snapshotVersion;
    if (!version) return;
    if (primary && !offline && !bridge.isConnected() && preset.indicators.length) throw Error('请连接本机桥以加载主图指标');
    if (primary) stopLiveSubscription();
    try {
      const series = primary && !offline ? await fetchIndicators(bridge, version, preset.indicators) : [];
      if (revision !== request || chart !== adapter.getWorkspace().chart || version !== adapter.getCurrentSnapshot()?.meta.snapshotVersion) return;
      checkCanonicalSeries(series, version);
      updatingStudies = true;
      const skipped = replaceStudies(chart, preset, allowed, primary);
      if (primary) {
        adapter.setCanonicalIndicators(series);
        selected = preset.indicators;
      }
      notify(skipped ? '已套用可用指标，跳过当前图格不支持的指标' : '已套用「' + preset.name + '」');
    } finally {
      updatingStudies = false;
      if (primary && revision === request) syncLiveSubscription();
    }
    indicatorDialog?.sync();
    refresh();
    return;
  }
  const meta = await loadMarket({
    ...currentMarket(), market: preset.market, timeframe: preset.timeframe, indicators: preset.indicators,
    asOfMs: adapter.getReplayState().asOfMs,
  });
  if (!meta) return;
  if (offline) selected = preset.indicators;
  const request = revision;
  await adapter.whenReady();
  const chart = adapter.getChart();
  const available = await chart.availableNativeIndicators();
  if (revision !== request || adapter.getChart() !== chart) return;
  const allowed = new Set(available.filter(item => item.supported && !item.type.startsWith('janus.')).map(item => item.type));
  updatingStudies = true;
  try {
    for (const h of chart.indicators()) if (h.nativeType && !h.nativeType.startsWith('janus.')) h.remove();
    for (const { type, inputs, visible } of preset.natives) {
      if (!allowed.has(type)) continue;
      const handle = chart.addNativeIndicator(type, { inputs });
      if (visible === false) handle.setVisible(false);
    }
    adapter.setGridLayout(preset.layout);
    adapter.restoreGridCells(preset.grid, allowed, preset.sync);
    setThemePreset(preset.theme);
    restorePreferences(adapter, preset.preferences);
  } finally { updatingStudies = false; }
  indicatorDialog?.sync();
  refresh();
  notify(preset.natives.some(item => !allowed.has(item.type)) ? '已恢复工作区，跳过不支持的指标' : '已打开「' + preset.name + '」');
}

function wireControls() {
  menu.role = 'menu';
  menu.onkeydown = event => moveMenuFocus(event, [...menu.querySelectorAll('button')]);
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
    playback?.pause();
    const mode = renderer.value === 'webgl' ? 'webgl' : 'canvas';
    renderer.disabled = true;
    try {
      pine?.reset();
      review?.reset();
      const actual = await adapter.setRendererMode(mode);
      if (actual !== mode) notify('WebGL 2 不可用，已切换到 Canvas 2D');
    } finally {
      renderer.disabled = false;
      playback?.render();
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
  openMarketHub: () => hub?.open(),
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
  const previewEndpoint = url.searchParams.get('preview') === '1' ? endpoint : null;
  if (token !== null) {
    url.searchParams.delete('token');
    history.replaceState(history.state, '', url);
  }
  unregisterActions = installActions();
  unregisterIndicatorsOverride = registerIndicatorsSlotOverride(() => indicatorDialog?.open());
  await adapter.mount(el('chart-host'), {
    onDrawingChange: persist,
    onReplayChange: () => {
      for (const doc of cellDocuments.values()) doc.refresh();
      if (updatingStudies) return;
      syncQuoteSubscription();
      refresh();
      resetAnalysis();
      syncLiveSubscription();
    },
  });
  playback = createReplayControls({ adapter, step: stepReplay, exit: exitReplay, notify });
  wireControls();
  const getHost = () => adapter.getWorkspace().root;
  const getFavorites = () => symbolFavorites;
  sidePanels = createSidePanels({
    getSession: hubFeed.getSession, aiPanelElement: el('ai-panel'), onAsk: askDrawing,
    onSelectMarket: selectMarket,
    getFavorites, onFavoritesChange: updateFavorites,
    onToggleDefaultPrivate: setDefaultPrivate,
    onExportDrawings: () => run(exportDrawings),
    onImportDrawings: file => run(() => importDrawingsFile(file)),
    onOpenMarketHub: () => hub?.open(),
    onOpenSymbolSearch: () => symbolDialog?.open(),
  });
  el('ai-panel').hidden = false;
  const getMarket = () => currentMarket().market;
  const unregisterBase = sidePanels.mountAll(adapter);
  pine = createPineEditor(adapter, notify, () => getMode() === 'live', prompt => {
    openAiPanel();
    review?.prefill(prompt, true);
  }, source => {
    const send = review?.prepareReview(source);
    if (send) return message => { openAiPanel(); send(message); };
    return undefined;
  });
  review = createReviewPanel({
    adapter, bridge, host: el('ai-panel'), notify, record: (q, reply) => desk?.record?.(q, reply),
    connection: () => {
      if (offline || !bridge.isConnected()) return 'offline';
      return field('bridge-url').value.trim() === previewEndpoint ? 'preview' : 'paired';
    },
    share: () => pine?.share(), stageDraft: source => pine?.stageDraft(source), openEditor: () => pine?.open(),
  });
  desk = createResearchDesk({ adapter, bridge, favorites: getFavorites, getMode, notify,
    ask: prompt => { openAiPanel(); review?.prefill(prompt); },
    prepareReview: () => review?.prepareReview(),
  });
  el('ai-panel').querySelector('.jr-panel')?.after(desk.root);
  hub = createMarketHub({
    getHost, getCatalog: () => catalog, getFavorites, onFavoritesChange: updateFavorites,
    getActiveId: () => formatMarketId(getMarket()), onSelect: selectMarket,
    getHistory: hubFeed.getHistory, getCutoff, discover: hubFeed.discover,
    getMode, getDailyBars: hubFeed.getDailyBars, notify,
  });
  tpo = createTpo({
    getMarket, getMode, getTimeframe: () => currentMarket().timeframe, getBars: () => adapter.getDisplayedBars(),
  });
  flow = createTradeFlow({ bridge, getMarket, getMode, notify });
  orderBook = createOrderBook({ bridge, getMarket, getMode, notify });
  alerts = createAlerts({
    adapter, bridge, getMarket, getMode, getQuotes: () => quotesMap, select: selectMarket, notify,
    onTrigger: alert => desk?.onTrigger(alert),
    onChange: () => queueMicrotask(syncAlerts),
  });
  spaces = createWorkspaces({ adapter, getIndicators: () => selected, restore: restoreWorkspace, notify });
  const unregisterTools = [
    adapter.mountSidePanel({
      id: 'janus.flow', label: '逐笔成交与足迹', icon: 'janus-flow', order: 15,
      element: flow.root, onShow: flow.onShow, onHide: flow.onHide,
      width: 360, minWidth: 292, maxWidth: 520, resizable: true,
    }),
    adapter.mountSidePanel({
      id: 'janus.tpo', label: 'TPO 价格分布', icon: 'janus-tpo', order: 16,
      element: tpo.root, onShow: tpo.onShow, onHide: tpo.onHide,
      width: 360, minWidth: 292, maxWidth: 620, resizable: true,
    }),
    adapter.mountSidePanel({
      id: 'janus.depth', label: '盘口深度', icon: 'janus-depth', order: 14,
      element: orderBook.root, onShow: orderBook.onShow, onHide: orderBook.onHide,
      width: 336, minWidth: 280, maxWidth: 520, resizable: true,
    }),
    adapter.mountSidePanel({
      id: 'janus.alerts', label: '价格提醒', icon: 'janus-alerts', order: 12,
      element: alerts.root, onShow: alerts.refresh, width: 310, minWidth: 260, maxWidth: 440, resizable: true,
    }),
    adapter.mountSidePanel({
      id: 'janus.spaces', label: '工作区', icon: 'janus-spaces', order: 35,
      element: spaces.root, onShow: spaces.refresh, onHide: spaces.hide, width: 320, minWidth: 270, maxWidth: 440, resizable: true,
    }),
  ];
  unregisterPanels = () => { unregisterTools.forEach(stop => stop()); unregisterBase(); };
  symbolDialog = createSymbolDialog({
    getSession: hubFeed.getSession, discover: hubFeed.discover,
    getHost, onSelect: selectMarket, getFavorites, onFavoritesChange: updateFavorites,
    onOpenMarketHub: () => hub?.open(),
    searchRemote: query => getMode() === 'live' ? searchSymbolsBridge(bridge, query) : Promise.resolve([]),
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
  quoteFeed.stop();
  releaseToolbar?.();
  symbolDialog?.destroy();
  indicatorDialog?.destroy();
  playback?.destroy();
  unregisterPanels?.();
  unregisterActions.forEach(stop => stop());
  hubFeed.reset();
  hub?.destroy();
  orderBook?.destroy();
  flow?.destroy();
  tpo?.destroy();
  alerts?.destroy();
  spaces?.destroy();
  pine?.destroy();
  review?.destroy();
  desk?.destroy();
  unregisterIndicatorsOverride?.();
});

run(start);
