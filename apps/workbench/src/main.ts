import './styles.css';
import { TradeCanvasAdapter, checkCanonicalSeries } from '@tragent-janus/adapter-tradecanvas';
import {
  CanonicalIndicatorRequestSchema, JanusServiceError, MarketRefSchema, TimeframeSchema,
  type ApplyMarketSnapshotPayload, type BarSnapshot, type CanonicalIndicatorRequest,
  type IndicatorSeries, type IndicatorSpec, type ReplayState,
} from '@tragent-janus/protocol';
import { BridgeClient } from './bridgeClient';
import { addOwnerDrawing, createCommandHandler } from './commands';
import { drawingKey, fetchIndicators, fetchMarket, type MarketRequest } from './market';

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const field = (id: string) => el<HTMLInputElement | HTMLSelectElement>(id);
const adapter = new TradeCanvasAdapter();
const bridge = new BridgeClient(createCommandHandler(adapter, applyCommand), disconnected);
const studies: [string, CanonicalIndicatorRequest][] = [
  ['Vegas', { kind: 'vegas' }], ['EMA20', { kind: 'ema', params: { period: 20 } }],
  ['BOLL', { kind: 'boll' }], ['VWAP', { kind: 'vwap' }],
  ['RSI14', { kind: 'rsi', params: { period: 14 } }], ['MACD', { kind: 'macd' }],
  ['ATR14', { kind: 'atr', params: { period: 14 } }],
];
let offline = true;
let connecting = false;
let revision = 0;
let activeKey = '';
let limit = 320;
let noticeTimer: number;
let selected: CanonicalIndicatorRequest[] = [];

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

function run(task: () => Promise<unknown>) {
  void task().catch(error => notify(errorText(error)));
}

function label(spec: IndicatorSpec): string {
  const period = typeof spec.params.period === 'number' ? spec.params.period : '';
  return spec.kind.toUpperCase() + period;
}

function refresh() {
  const connected = bridge.isConnected();
  const status = connecting ? '连接中' : connected ? '已连接' : '未连接';
  el('status-label').textContent = connecting ? status : offline ? '离线演示' : status;
  el('bridge-status').dataset.live = String(connected && !offline);
  el('connection').textContent = status;
  el('connection').dataset.live = String(connected);
  el('connect').hidden = connected;
  el('disconnect').hidden = !connected;
  el<HTMLButtonElement>('connect').disabled = connecting;
  field('bridge-url').disabled = field('token').disabled = connected || connecting;

  const meta = adapter.getCurrentSnapshot()?.meta;
  el('version').textContent = meta?.snapshotVersion.slice(0, 12) ?? '—';
  el('version').title = meta?.snapshotVersion ?? '';
  const active = adapter.getActiveIndicators();
  el('active-studies').textContent = active.map(label).join('、') || '无';
  const drawings = adapter.getDrawings();
  const count = drawings.filter(d => d.meta.private).length;
  el('public-count').textContent = String(drawings.length - count);
  el('private-count').textContent = String(count);
  el('private').setAttribute('aria-pressed', String(adapter.getDefaultOwnerPrivate()));
  for (const [i, [name, study]] of studies.entries()) {
    const button = el('indicators').children[i]!;
    button.setAttribute('aria-pressed', String(selected.some(s => matches(s, study))));
    button.setAttribute('title', connected ? name : '连接本机桥后加载此指标');
  }
  const { active: replaying, asOfMs } = adapter.getReplayState();
  el('replay').dataset.active = String(replaying);
  el('exit-replay').hidden = !replaying;
  el('replay-badge').textContent = asOfMs === null ? '回放' : '回放 ' + utc(asOfMs).slice(5, 16).replace('T', ' ');
  field('renderer').value = adapter.getRendererMode();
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
  refresh();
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

function apply(
  snapshot: BarSnapshot, series: IndicatorSeries[], demo: boolean, replay?: ReplayState,
) {
  const { market, timeframe, snapshotVersion } = snapshot.meta;
  checkCanonicalSeries(series, snapshotVersion);
  const key = drawingKey(snapshot.meta);
  const changed = activeKey !== key;
  if (changed || demo !== offline) {
    adapter.setPriceLines([]);
    adapter.setMarks([]);
  }
  if (changed) activeKey = '';
  offline = demo;
  adapter.setSnapshot(snapshot, replay);
  if (changed) restore(key);
  adapter.setCanonicalIndicators(series);
  field('venue').value = market.venue;
  field('market-type').value = market.marketType;
  field('symbol').value = market.symbol;
  field('timeframe').value = timeframe;
  if (!demo) selected = series.map(s => CanonicalIndicatorRequestSchema.parse(s.spec));
  refresh();
}

function applyCommand({ snapshot, indicators, replay }: ApplyMarketSnapshotPayload) {
  if ((replay.snapshotVersion && replay.snapshotVersion !== snapshot.meta.snapshotVersion) ||
      replay.active !== (replay.asOfMs !== null) || replay.asOfMs !== snapshot.meta.asOfMs) {
    throw new JanusServiceError('INVALID_PARAMS', 'Replay state does not match snapshot', 400);
  }
  revision++;
  apply(snapshot, indicators, false, replay);
  if (!replay.active) limit = Math.min(1500, snapshot.bars.length || limit);
}

function readMarket(): MarketRequest {
  return {
    market: MarketRefSchema.parse({
      venue: field('venue').value, marketType: field('market-type').value,
      symbol: field('symbol').value.trim().toUpperCase(),
    }),
    timeframe: TimeframeSchema.parse(field('timeframe').value),
    limit, indicators: selected,
  };
}

async function loadMarket(req: MarketRequest) {
  const current = ++revision;
  const result = await fetchMarket(bridge, req);
  // A newer user selection or a server push owns the viewport.
  if (current !== revision) return;
  limit = req.limit ?? 200;
  apply(result.snapshot, result.indicators, result.offline);
  if (result.offline && req.asOfMs != null) adapter.replayTo(req.asOfMs);
  return result.snapshot.meta;
}

async function toggleStudy(study: CanonicalIndicatorRequest) {
  const next = selected.some(s => matches(s, study))
    ? selected.filter(s => !matches(s, study)) : [...selected, study];
  const snapshot = adapter.getCurrentSnapshot();
  if (!bridge.isConnected() || offline || !snapshot) {
    selected = next;
    refresh();
    notify('已更新选择，连接本机桥后加载指标');
    return;
  }
  const current = ++revision;
  const series = await fetchIndicators(bridge, snapshot.meta.snapshotVersion, next);
  if (current !== revision) return;
  adapter.setCanonicalIndicators(series);
  selected = next;
  refresh();
}

function disconnected() {
  revision++;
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
    await loadMarket(readMarket());
  } catch (error) {
    el('bridge-feedback').textContent = errorText(error);
    notify(errorText(error));
    if (!adapter.getCurrentSnapshot() && !bridge.isConnected()) await loadMarket(readMarket());
  } finally {
    connecting = false;
    refresh();
  }
}

function exportDrawings() {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([adapter.exportDrawingStore()], { type: 'application/json' }));
  link.download = activeKey.replace(/:/g, '-') + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function wireControls() {
  for (const [name, req] of studies) {
    const button = document.createElement('button');
    button.textContent = name;
    button.onclick = () => run(() => toggleStudy(req));
    el('indicators').append(button);
  }
  el('market-form').onsubmit = event => {
    event.preventDefault();
    run(() => loadMarket(readMarket()));
  };
  el('bridge').onsubmit = event => {
    event.preventDefault();
    run(connect);
  };
  el('disconnect').onclick = () => {
    bridge.disconnect();
    el('bridge').hidePopover();
  };
  el('private').onclick = () => {
    adapter.setDefaultOwnerPrivate(!adapter.getDefaultOwnerPrivate());
    refresh();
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
  el('copy').onclick = () => run(async () => {
    const version = adapter.getCurrentSnapshot()?.meta.snapshotVersion;
    if (version) {
      await navigator.clipboard.writeText(version);
      notify('已复制完整快照版本');
    }
  });
  field('renderer').onchange = () => run(async () => {
    const mode = field('renderer').value === 'webgl' ? 'webgl' : 'canvas';
    const actual = await adapter.setRendererMode(mode);
    if (actual !== mode) notify('WebGL 2 不可用，已切换到 Canvas 2D');
    refresh();
  });
  adapter.getChart().on('rendererChange', ({ payload }) => { field('renderer').value = payload.renderer; });
  // Native legend/object-tree actions can change the set during a batch replacement.
  // Read once the engine has finished dispatching the current change.
  let queued = false;
  for (const event of ['indicatorAdd', 'indicatorRemove'] as const) {
    adapter.getChart().on(event, () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!offline) selected = adapter.getActiveIndicators().map(spec => CanonicalIndicatorRequestSchema.parse(spec));
        refresh();
      });
    });
  }
  el('replay').onclick = () => {
    const bars = adapter.getCurrentSnapshot()?.bars ?? [];
    const cutoff = adapter.getReplayState().asOfMs ?? bars[Math.floor(bars.length * .8)]?.closeMs;
    if (cutoff != null) field('cutoff').value = utc(Math.ceil(cutoff / 1000) * 1000);
  };
  el('replay-popup').onsubmit = event => {
    event.preventDefault();
    const asOfMs = Date.parse(field('cutoff').value + 'Z');
    el('replay-popup').hidePopover();
    run(async () => {
      const meta = adapter.getCurrentSnapshot()?.meta;
      if (!meta) return;
      if (!bridge.isConnected()) {
        revision++;
        adapter.replayTo(asOfMs);
      } else {
        await loadMarket({ market: meta.market, timeframe: meta.timeframe, limit, indicators: selected, asOfMs });
      }
    });
  };
  el('exit-replay').onclick = () => run(async () => {
    const meta = adapter.getCurrentSnapshot()?.meta;
    if (!meta) return;
    if (meta.asOfMs === null) adapter.exitReplay();
    else await loadMarket({ market: meta.market, timeframe: meta.timeframe, limit, indicators: selected });
  });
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
  await adapter.mount(el('chart-host'), { onDrawingChange: persist, onReplayChange: refresh });
  wireControls();
  const panel = el('ai-panel');
  adapter.mountExternalPanel({ id: 'janus-ai', label: 'AI / 外部面板', element: panel, onShow: refresh });
  panel.hidden = false;
  if (window.innerWidth >= 1200) adapter.getWidget().openPanel('janus-ai');
  field('bridge-url').value = endpoint ?? '';
  field('token').value = token ?? '';
  if (endpoint && token) await connect();
  else await loadMarket(readMarket());
  window.__JANUS_WORKBENCH__ = workbench;
}

run(start);
