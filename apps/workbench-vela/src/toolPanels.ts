import { createToggleGroup } from '@luxalgo/vela-ui/toggle-group';
import { nativeStudySettings, type VelaAdapter } from '@tragent-janus/adapter-vela';
import { formatMarketId, type CanonicalIndicatorRequest, type MarketQuote, type MarketRef } from '@tragent-janus/protocol';
import type { MarketMode } from './hubFeed';
import { alertSchema, crossed, readList, workspaceSchema, type PriceAlert, type WorkspacePreset } from './localTools';
import './toolPanels.css';

type Notice = (text: string) => void;
function node<K extends keyof HTMLElementTagNameMap>(tag: K, value?: string, cls?: string) {
  const el = document.createElement(tag);
  if (value) el.textContent = value;
  if (cls) el.className = cls;
  return el;
}
function button(label: string, click: () => void) {
  const btn = node('button', label);
  btn.type = 'button';
  btn.onclick = click;
  return btn;
}
function section() {
  const root = node('section', '', 'janus-side-panel janus-tools');
  const form = node('form');
  const heading = node('strong');
  const note = node('p', '', 'muted-note');
  const input = node('input');
  input.required = true;
  input.autocomplete = 'off';
  const submit = node('button', '', 'jt-submit');
  submit.type = 'submit';
  const row = node('div', '', 'jt-entry');
  row.append(input, submit);
  const list = node('div', '', 'jt-list');
  form.append(heading, row);
  root.append(form, note, list);
  return { root, form, heading, note, input, submit, row, list };
}
function item(title: string, description: string, ...actions: HTMLButtonElement[]) {
  const entry = node('article');
  const controls = node('div', '', 'jt-actions');
  controls.append(...actions);
  entry.append(node('strong', title), node('span', description), controls);
  return entry;
}
function save(key: string, items: unknown[], notify: Notice) {
  try { localStorage.setItem(key, JSON.stringify(items)); }
  catch { notify('本地存储不可用，修改仅在当前页面保留'); }
}

const prices = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 10 });
const directions = { up: '上穿', down: '下穿', both: '双向穿越' };

export function createAlerts(deps: {
  getMarket(): MarketRef; getMode(): MarketMode; getQuotes(): ReadonlyMap<string, MarketQuote>;
  select(market: MarketRef): void; notify: Notice; onChange(): void;
}) {
  const key = 'janus:vela-alerts:v1';
  const alerts = readList(key, alertSchema, 50);
  const { root, form, heading, note, input, submit, row, list } = section();
  const direction = createToggleGroup({
    label: '触发方向', defaultValue: 'up', size: 'sm', fill: true,
    items: Object.entries(directions).map(([value, label]) => ({ value, label })),
  });
  const latest = button('—', () => {
    const q = currentQuote();
    if (q) input.value = String(q.last);
  });
  latest.className = 'jt-quote';
  latest.title = '填入当前报价';
  row.before(latest, direction.el);
  input.type = 'number';
  input.step = 'any';
  input.inputMode = 'decimal';
  input.placeholder = '目标价格';
  input.setAttribute('aria-label', '目标价格');
  submit.textContent = '添加提醒';
  let marketId = '';
  function currentQuote() {
    return deps.getMode() === 'live' ? deps.getQuotes().get(marketId) : undefined;
  }
  function quoteLabel() {
    const quote = currentQuote();
    latest.disabled = !quote;
    latest.textContent = quote ? '最新价  ' + prices.format(quote.last) : '暂无实时报价';
  }
  function persist() {
    save(key, alerts, deps.notify);
    deps.onChange();
    refresh();
  }
  function refresh() {
    const mode = deps.getMode();
    const live = mode === 'live';
    const id = formatMarketId(deps.getMarket());
    if (marketId !== id || !live) input.value = '';
    marketId = id;
    heading.textContent = id;
    quoteLabel();
    input.disabled = submit.disabled = !live;
    const replay = mode === 'replay';
    note.textContent = live ? '仅在本页连接期间监测，按相邻报价判断穿越。每条提醒触发一次。'
      : replay ? '回放期间停止监测，隐藏提醒记录。' : '连接本机桥后可按实时报价监测价格穿越。';
    list.replaceChildren();
    if (replay) return;
    if (!alerts.length) list.append(node('p', '暂无价格提醒', 'muted-note'));
    for (const alert of alerts) {
      const { status, triggered, market } = alert;
      const symbol = formatMarketId(market);
      const active = status === 'active';
      const toggle = button(active ? '暂停' : status === 'fired' ? '重新启用' : '启用', () => {
        if (!active && duplicate(alert)) return deps.notify('已有相同提醒');
        alert.status = active ? 'paused' : 'active';
        alert.created = Date.now();
        delete alert.triggered;
        persist();
      });
      toggle.disabled = !live && !active;
      const state = status === 'fired' && triggered
        ? '已触发 · ' + prices.format(triggered.price) + ' · ' + new Date(triggered.time).toLocaleString()
        : active && live ? (deps.getQuotes().has(symbol) ? '监测中' : '等待报价') : active ? '等待连接' : '已暂停';
      const card = item(symbol, directions[alert.direction] + ' ' + prices.format(alert.target),
        button('查看图表', () => deps.select(market)), toggle,
        button('删除', () => { alerts.splice(alerts.indexOf(alert), 1); persist(); }));
      card.querySelector('.jt-actions')!.before(node('span', state, 'jt-state'));
      card.dataset.state = status;
      list.append(card);
    }
  }
  function duplicate(candidate: PriceAlert) {
    return alerts.some(a => a.status === 'active' && formatMarketId(a.market) === formatMarketId(candidate.market) &&
      a.target === candidate.target && a.direction === candidate.direction);
  }
  form.onsubmit = event => {
    event.preventDefault();
    if (deps.getMode() !== 'live') return;
    if (!currentQuote()) return deps.notify('请等待该品种的实时报价');
    if (alerts.length >= 50) return deps.notify('最多保存 50 条，请先清理旧提醒');
    const parsed = alertSchema.safeParse({
      market: deps.getMarket(), target: input.valueAsNumber, direction: direction.values[0],
      status: 'active', created: Date.now(),
    });
    if (!parsed.success) return deps.notify('请输入大于零的有效价格');
    if (duplicate(parsed.data)) return deps.notify('已有相同提醒');
    alerts.unshift(parsed.data);
    input.value = '';
    persist();
  };
  function onQuote(before: MarketQuote | undefined, after: MarketQuote) {
    if (deps.getMode() !== 'live') return;
    if (after.marketId === marketId) quoteLabel();
    const fired: PriceAlert[] = [];
    for (const alert of alerts) {
      if (formatMarketId(alert.market) !== after.marketId || !crossed(alert, before, after, Date.now())) continue;
      alert.status = 'fired';
      alert.triggered = { price: after.last, time: after.timeMs };
      fired.push(alert);
    }
    if (fired.length) {
      persist();
      deps.notify(after.marketId + ' · ' + fired.map(a => directions[a.direction] + ' ' + prices.format(a.target)).join('、'));
    } else if (!before && alerts.some(a => formatMarketId(a.market) === after.marketId)) refresh();
  }
  return {
    root, refresh, onQuote, destroy: () => direction.destroy(),
    activeMarkets: () => alerts.filter(a => a.status === 'active').map(a => a.market),
  };
}

export function createWorkspaces(deps: {
  adapter: VelaAdapter; getIndicators(): CanonicalIndicatorRequest[];
  restore(preset: WorkspacePreset): Promise<void>; notify: Notice;
}) {
  const key = 'janus:vela-workspaces:v1';
  const presets = readList(key, workspaceSchema, 20);
  const { root, form, heading, note, input, submit, list } = section();
  const { adapter } = deps;
  input.maxLength = 36;
  input.placeholder = '工作区名称';
  input.setAttribute('aria-label', '工作区名称');
  submit.textContent = '保存';
  note.textContent = '保存主图品种、周期、指标、布局、联动和主题。绘图单独保存，切换时保留回放截止时间。';
  let loading = false;
  function persist() {
    save(key, presets, deps.notify);
    refresh();
  }
  function refresh() {
    const meta = adapter.getCurrentSnapshot()?.meta;
    heading.textContent = meta ? [formatMarketId(meta.market), meta.timeframe, adapter.getGridLayout()].join(' · ') : '等待主图';
    submit.disabled = !meta || loading;
    list.replaceChildren();
    if (!presets.length) list.append(node('p', '暂无本地工作区', 'muted-note'));
    for (const preset of presets) {
      const open = button('打开', async () => {
        if (loading) return;
        loading = true;
        refresh();
        try { await deps.restore(preset); }
        catch (error) { deps.notify(error instanceof Error ? error.message : '无法恢复工作区'); }
        finally { loading = false; refresh(); }
      });
      open.disabled = loading;
      const desc = [formatMarketId(preset.market), preset.timeframe, preset.layout,
        (preset.natives.length + preset.indicators.length) + ' 项指标'].join(' · ');
      list.append(item(preset.name, desc, open, button('重命名', () => {
        const name = prompt('工作区名称', preset.name)?.trim();
        if (!name || name === preset.name) return;
        if (name.length > 36 || presets.some(p => p.name === name)) return deps.notify('名称已存在或超过 36 个字符');
        preset.name = name;
        persist();
      }), button('删除', () => {
        if (!confirm('删除工作区「' + preset.name + '」？绘图将保留。')) return;
        presets.splice(presets.indexOf(preset), 1);
        persist();
      })));
    }
  }
  form.onsubmit = event => {
    event.preventDefault();
    const meta = adapter.getCurrentSnapshot()?.meta;
    if (!meta || loading) return;
    const name = input.value.trim();
    if (!name) return deps.notify('请输入工作区名称');
    const idx = presets.findIndex(p => p.name === name);
    if (idx >= 0 && !confirm('覆盖工作区「' + name + '」？')) return;
    if (idx < 0 && presets.length >= 20) return deps.notify('最多保存 20 个工作区');
    const natives = nativeStudySettings(adapter.getChart());
    const parsed = workspaceSchema.safeParse({
      name, market: meta.market, timeframe: meta.timeframe, layout: adapter.getGridLayout(),
      sync: adapter.getGridSync(), theme: adapter.getThemePreset(), indicators: deps.getIndicators(), natives,
    });
    if (!parsed.success) return deps.notify('当前图表配置无法保存，请检查指标与参数');
    if (idx >= 0) presets.splice(idx, 1);
    presets.unshift(parsed.data);
    input.value = '';
    persist();
  };
  return { root, refresh };
}
