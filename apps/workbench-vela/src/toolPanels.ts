import { createToggleGroup } from '@luxalgo/vela-ui/toggle-group';
import { captureStudies } from './studyTemplates';
import { createAppearancePreview } from './appearancePreview';
import { velaLayoutLabel, type VelaAdapter } from '@tragent-janus/adapter-vela';
import { formatMarketId, type CanonicalIndicatorRequest, type MarketQuote, type MarketRef } from '@tragent-janus/protocol';
import type { MarketMode } from './hubFeed';
import { createAlertSources, projectLine, sources } from './alertSources';
import type { BridgeClient } from './bridgeClient';
import {
  alertEvent, alertEventSchema, alertTarget, alertSchema, crossed, readList, profileFileSchema, studyTemplateSchema, workspaceSchema,
  type StudyTemplate, type PriceAlert, type WorkspacePreset,
} from './localTools';
import { appearanceSchema, previewAppearance, type Appearance } from './appearance';
import { capturePreferences, setupWorkspaceExtras } from './workspaceExtras';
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
  adapter: VelaAdapter; bridge: BridgeClient;
  getMarket(): MarketRef; getMode(): MarketMode; getQuotes(): ReadonlyMap<string, MarketQuote>;
  select(market: MarketRef): void; notify: Notice; onChange(): void; onTrigger?(alert: PriceAlert): void;
}) {
  const key = 'janus:vela-alerts:v1';
  const alerts = readList(key, alertSchema, 50);
  const historyKey = 'janus:vela-alert-history:v1';
  const history = readList(historyKey, alertEventSchema, 100);
  const historyPane = node('details', '', 'jt-history');
  const historyHeader = node('summary');
  const events = node('div');
  historyPane.append(historyHeader, events);
  const readPrice = (id: string, at: number) => deps.adapter.primaryDrawingPrice(id, at);
  const { root, form, heading, note, input, submit, row, list } = section();
  note.after(historyPane);
  const direction = createToggleGroup({
    label: '触发方向', defaultValue: 'up', size: 'sm', fill: true,
    items: Object.entries(directions).map(([value, label]) => ({ value, label })),
  });
  const feed = createAlertSources(deps.bridge, check);
  let selected: { private: boolean; id: string; signature: string; line: NonNullable<PriceAlert['line']> } | undefined;
  const source = node('select');
  source.setAttribute('aria-label', '提醒价格来源');
  for (const [id, label] of Object.entries(sources)) source.add(new Option(label, id));
  const memo = node('input');
  memo.maxLength = 120;
  memo.placeholder = '备注（选填）';
  memo.setAttribute('aria-label', '提醒备注');
  const pick = node('select');
  pick.setAttribute('aria-label', '按主图画线提醒');
  const how = node('p', '', 'muted-note');
  function clearLine() {
    selected = undefined;
    pick.value = '';
    how.hidden = true;
  }
  function fromLine(id: string) {
    clearLine();
    input.value = '';
    if (!id || deps.getMode() !== 'live') return;
    const drawing = deps.adapter.getDrawings().find(d => d.id === id);
    const projected = drawing && projectLine(drawing, Date.now(), readPrice);
    if (!drawing || !projected) return deps.notify('无法取得主图画线的当前价格');
    const { line, target } = projected;
    pick.value = id;
    input.value = String(target);
    selected = { private: drawing.meta.private, id, line, signature: JSON.stringify(drawing) };
    how.textContent = line.slope ? '按当前斜率延伸，创建后不会跟随改线。' : '按画线价格创建，后续改线不会改变提醒。';
    how.hidden = false;
  }
  pick.onchange = () => fromLine(pick.value);
  input.oninput = clearLine;
  const permission = button('启用浏览器通知', async () => {
    try {
      const result = await Notification.requestPermission();
      deps.notify(result === 'granted' ? '已启用浏览器通知' : '未获得通知权限，仍在页面内提醒');
    } catch { deps.notify('浏览器不支持通知，仍在页面内提醒'); }
    refresh();
  });
  const latest = button('—', () => {
    const q = currentQuote();
    if (q) { clearLine(); input.value = String(q.last); }
  });
  latest.className = 'jt-quote';
  latest.title = '填入当前报价';
  row.before(latest, source, direction.el, pick, how, memo);
  form.append(permission);
  input.type = 'number';
  input.step = 'any';
  input.inputMode = 'decimal';
  input.placeholder = '目标价格';
  input.setAttribute('aria-label', '目标价格');
  submit.textContent = '添加提醒';
  const extras = setupWorkspaceExtras({
    adapter: deps.adapter, live: () => deps.getMode() === 'live', notify: deps.notify,
    price(value) {
      clearLine();
      input.value = String(value);
      input.focus();
    },
  });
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
    extras.bind();
    const mode = deps.getMode();
    const live = mode === 'live';
    const id = formatMarketId(deps.getMarket());
    if (!live) feed.reset();
    if (marketId !== id || !live) {
      clearLine();
      memo.value = input.value = '';
      source.value = 'last';
    }
    source.disabled = pick.disabled = memo.disabled = !live;
    source.options[2]!.disabled = deps.getMarket().marketType !== 'perp';
    permission.hidden = !('Notification' in window) || Notification.permission === 'granted' || !live;
    pick.replaceChildren(new Option('固定价格或选取主图画线', ''));
    if (live) for (const drawing of deps.adapter.getDrawings()) {
      const projected = projectLine(drawing, Date.now(), readPrice);
      if (!projected) continue;
      const desc = (drawing.text || (projected.line.slope ? '趋势线' : '水平线')).slice(0, 32);
      pick.add(new Option(desc + ' · ' + prices.format(projected.target), drawing.id));
    }
    pick.value = selected?.id ?? '';
    how.hidden = !selected;
    marketId = id;
    heading.textContent = id;
    quoteLabel();
    input.disabled = submit.disabled = !live;
    const replay = mode === 'replay';
    note.textContent = live ? '仅在本页连接期间监测，按相邻报价判断穿越。每条提醒触发一次。'
      : replay ? '回放期间停止监测，隐藏提醒记录。' : '连接本机桥后可按实时报价监测价格穿越。';
    list.replaceChildren();
    historyPane.hidden = replay || !history.length;
    historyHeader.textContent = replay ? '' : '触发记录 · ' + history.length;
    events.replaceChildren();
    if (!replay && history.length) {
      for (const entry of history) {
        const card = node('div');
        card.append(node('strong', formatMarketId(entry.market) + ' · ' + directions[entry.direction] + ' ' + prices.format(entry.threshold)),
          node('div', sources[entry.source] + ' ' + prices.format(entry.observed) + ' · ' + new Date(entry.at).toLocaleString()),
          node('div', entry.memo));
        events.append(card);
      }
      events.append(button('清空记录', () => {
        if (!confirm('清空本地触发记录？提醒规则将保留。')) return;
        history.length = 0;
        save(historyKey, history, deps.notify);
        refresh();
      }));
    }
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
      const ready = alert.source === 'last' ? deps.getQuotes().has(symbol) : feed.ready(alert.source, symbol);
      const state = status === 'fired' && triggered
        ? '已触发 · ' + prices.format(triggered.price) + ' · ' + new Date(triggered.time).toLocaleString()
        : active && live ? (ready ? '监测中' : '等待报价') : active ? '等待连接' : '已暂停';
      const threshold = alertTarget(alert, triggered?.time ?? Date.now());
      const card = item(symbol, [sources[alert.source], directions[alert.direction], prices.format(threshold),
        alert.line?.slope ? '趋势线' : '', alert.memo].filter(Boolean).join(' · '),
        button('查看图表', () => deps.select(market)), toggle,
        button('删除', () => { alerts.splice(alerts.indexOf(alert), 1); persist(); }));
      card.querySelector('.jt-actions')!.before(node('span', state, 'jt-state'));
      card.dataset.state = status;
      list.append(card);
    }
  }
  function duplicate(candidate: PriceAlert) {
    return alerts.some(a => a.status === 'active' && formatMarketId(a.market) === formatMarketId(candidate.market) &&
      a.source === candidate.source && a.direction === candidate.direction &&
      (a.line?.slope ?? 0) === (candidate.line?.slope ?? 0) &&
      alertTarget(a, candidate.line?.time ?? 0) === candidate.target);
  }
  form.onsubmit = event => {
    event.preventDefault();
    if (deps.getMode() !== 'live') return;
    if (!currentQuote()) return deps.notify('请等待该品种的实时报价');
    if (alerts.length >= 50) return deps.notify('最多保存 50 条，请先清理旧提醒');
    if (selected && (selected.signature !== JSON.stringify(deps.adapter.getDrawings().find(d => d.id === selected?.id))
        || readPrice(selected.id, Date.now()) == null)) {
      clearLine();
      input.value = '';
      refresh();
      return deps.notify('画线已变化，请重新选择');
    }
    const parsed = alertSchema.safeParse({
      memo: memo.value.trim(), source: source.value, line: selected?.line, private: selected?.private,
      market: deps.getMarket(), target: input.valueAsNumber, direction: direction.values[0],
      status: 'active', created: Date.now(),
    });
    if (!parsed.success) return deps.notify('请输入大于零的有效价格');
    if (duplicate(parsed.data)) return deps.notify('已有相同提醒');
    alerts.unshift(parsed.data);
    clearLine();
    memo.value = input.value = '';
    persist();
  };
  function onQuote(before: MarketQuote | undefined, after: MarketQuote) {
    if (deps.getMode() !== 'live') return;
    if (after.marketId === marketId) quoteLabel();
    const extra = new Set(alerts.filter(a => a.status === 'active' && formatMarketId(a.market) === after.marketId)
      .map(a => a.source));
    for (const kind of extra) if (kind !== 'last') void feed.request(kind, after);
    check('last', before, after);
  }
  function check(kind: PriceAlert['source'], before: MarketQuote | undefined, after: MarketQuote) {
    if (deps.getMode() !== 'live') return;
    const fired: PriceAlert[] = [];
    for (const alert of alerts) {
      if (alert.source !== kind || !crossed(alert, before, after, Date.now())) continue;
      alert.status = 'fired';
      alert.triggered = { price: after.last, time: after.timeMs };
      fired.push(alert);
    }
    if (fired.length) {
      history.unshift(...fired.map(alertEvent));
      history.splice(100);
      save(historyKey, history, deps.notify);
      persist();
      for (const alert of fired) if (!alert.private) deps.onTrigger?.(structuredClone(alert));
      const message = after.marketId + ' · ' + sources[kind] + ' · ' + fired.map(a =>
        directions[a.direction] + ' ' + prices.format(alertTarget(a, after.timeMs))).join('、');
      deps.notify(message);
      if ('Notification' in window && Notification.permission === 'granted') {
        try { new Notification('Janus 价格提醒', { body: message }); } catch { /* In-page notice is still shown. */ }
      }
    } else if (!before && alerts.some(a => formatMarketId(a.market) === after.marketId)) refresh();
  }
  return {
    root, refresh, onQuote, fromLine, destroy: () => { extras.destroy(); feed.reset(); direction.destroy(); },
    activeMarkets: () => alerts.filter(a => a.status === 'active').map(a => a.market),
  };
}

export function createWorkspaces(deps: {
  adapter: VelaAdapter; getIndicators(): CanonicalIndicatorRequest[];
  restore(preset: WorkspacePreset, studiesOnly: boolean): Promise<void>; notify: Notice;
}) {
  const { adapter, notify } = deps;
  type Profile = WorkspacePreset | StudyTemplate | Appearance;
  const keys = { workspace: 'janus:vela-workspaces:v1', studies: 'janus:vela-studies:v1', appearance: 'janus:vela-appearance:v1' };
  const pinKey = 'janus:vela-study-pins:v1';
  const pins = new Set(readList(pinKey, studyTemplateSchema.shape.name, 20));
  const pinned = () => libraries.studies.filter(item => pins.has(item.name));
  const labels = { workspace: '工作区', studies: '指标模板', appearance: '外观' };
  const libraries = {
    workspace: readList(keys.workspace, workspaceSchema, 20),
    studies: readList(keys.studies, studyTemplateSchema, 20),
    appearance: readList(keys.appearance, appearanceSchema, 20),
  };
  const { root, form, heading, note, input, submit, list } = section();
  let loading = false;
  let revision = 0;
  let retired = false;
  const tabs = createToggleGroup({
    label: '配置类型', defaultValue: 'workspace', size: 'sm', fill: true,
    items: Object.entries(labels).map(([value, label]) => ({ value, label })),
    onValueChange() { revision++; input.value = ''; refresh(); },
  });
  const kind = () => tabs.values[0] as keyof typeof keys;
  const label = () => labels[kind()];
  const profiles = (): Profile[] => libraries[kind()];
  input.maxLength = 36;
  submit.textContent = '保存';
  form.prepend(tabs.el);

  function persist() {
    revision++;
    save(keys[kind()], profiles(), notify);
    if (kind() === 'studies') save(pinKey, pinned().map(p => p.name), notify);
    refresh();
  }

  function store(profile: Profile) {
    const items = profiles();
    const idx = items.findIndex(p => p.name === profile.name);
    if (idx >= 0 && !confirm('覆盖' + label() + '「' + profile.name + '」？')) return;
    if (idx < 0 && items.length >= 20) return notify('最多保存 20 个' + label());
    if (idx >= 0) items.splice(idx, 1);
    items.unshift(profile);
    input.value = '';
    persist();
  }

  function download(preset: Profile) {
    const data = profileFileSchema.parse({ version: 1, kind: kind(), preset });
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = node('a');
    const url = URL.createObjectURL(blob);
    a.href = url;
    a.download = 'janus-' + data.kind + '-' + preset.name.replace(/[^\p{L}\p{N}_. -]/gu, '_') + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const file = node('input');
  file.type = 'file';
  file.accept = '.json,application/json';
  file.hidden = true;
  const load = button('导入 JSON', () => file.click());
  load.className = 'jt-import';
  file.onchange = async () => {
    const selected = file.files?.[0];
    file.value = '';
    if (!selected || loading || retired) return;
    if (selected.size > 512 * 1024) return notify('文件过大，最多 512 KB');
    const current = ++revision;
    try {
      const data = profileFileSchema.parse(JSON.parse(await selected.text()));
      if (current !== revision || retired || !root.checkVisibility()) return;
      if (data.kind !== kind()) return notify('请切换到' + labels[data.kind] + '后导入');
      if (confirm('导入' + label() + '「' + data.preset.name + '」到本地列表？当前图表将保持不变。')) {
        store(data.preset);
      }
    } catch {
      if (current === revision && !retired) notify('请使用有效的 Janus 配置 JSON');
    }
  };
  const settings = button('图表设置', () => adapter.getChart().renderer.openSettings());
  settings.className = 'jt-import';
  const sample = node('div', '', 'jt-live-sample');
  const preview = node('div');
  const interactive = createAppearancePreview(preview);
  const colors = node('div', '', 'jt-colors');
  const buttons = new Map<'upColor' | 'downColor' | 'background', HTMLInputElement>();
  for (const [key, label] of [['upColor', '上涨'], ['downColor', '下跌'], ['background', '背景']] as const) {
    const group = node('label', label);
    const swatch = node('input');
    swatch.type = 'color';
    swatch.setAttribute('aria-label', label + '颜色');
    swatch.oninput = () => {
      if (retired || kind() !== 'appearance' || !root.checkVisibility()) return;
      const value = swatch.value;
      adapter.getChart().renderer.applyConfig(key === 'background'
        ? { layout: { background: value } } : { candles: key === 'upColor'
          ? { upColor: value, wickUpColor: value, borderUpColor: value }
          : { downColor: value, wickDownColor: value, borderDownColor: value } });
      showSample();
    };
    buttons.set(key, swatch);
    group.append(swatch);
    colors.append(group);
  }
  let observing: ReturnType<VelaAdapter['getChart']> | undefined;
  let unobserve: (() => void) | undefined;
  function showSample() {
    if (retired || kind() !== 'appearance' || !root.checkVisibility()) return interactive.hide();
    const parsed = appearanceSchema.shape.config.safeParse(adapter.getChart().renderer.getConfig());
    if (!parsed.success) return;
    const config = parsed.data;
    for (const [key, input] of buttons) {
      const value = key === 'background' ? config.layout.background : config.candles[key];
      if (value.match(/^#[a-f0-9]{6}$/i)) input.value = value;
    }
    interactive.show(adapter.getThemePreset(), config);
  }
  sample.append(preview, colors);
  const observer = new ResizeObserver(showSample);
  observer.observe(preview);
  note.after(sample, file, load, settings);

  async function applyStudy(preset: StudyTemplate) {
    const meta = adapter.getCurrentSnapshot()?.meta;
    if (!meta || retired || loading || !libraries.studies.includes(preset)) return;
    const secondary = adapter.getWorkspace().chart !== adapter.getChart();
    const detail = secondary && preset.indicators.length ? '仅主图可用的后端指标将跳过。' : '';
    if (!confirm('用「' + preset.name + '」替换当前图格的指标？' + detail)) return;
    await restore({
      ...preset, market: meta.market, timeframe: meta.timeframe, layout: adapter.getGridLayout(),
      sync: adapter.getGridSync(), theme: adapter.getThemePreset(),
    }, true);
  }

  async function restore(preset: WorkspacePreset, studiesOnly: boolean) {
    loading = true;
    revision++;
    refresh();
    try { await deps.restore(preset, studiesOnly); }
    catch (error) { notify(error instanceof Error ? error.message : '无法恢复配置'); }
    finally { loading = false; refresh(); }
  }

  function refresh() {
    if (retired) return;
    const meta = adapter.getCurrentSnapshot()?.meta;
    const ws = adapter.getWorkspace();
    const shortcut = ws.root.querySelector<HTMLElement>('[data-action-id="janus.templates"]');
    if (shortcut) shortcut.hidden = !pinned().length;
    const active = ws.chart.market;
    heading.textContent = kind() === 'studies' ? [active.symbol, active.timeframe, '图格 ' + (ws.cells().indexOf(ws.active) + 1)].join(' · ')
      : meta ? [formatMarketId(meta.market), meta.timeframe, velaLayoutLabel(adapter.getGridLayout())].join(' · ') : '等待主图';
    input.placeholder = label() + '名称';
    input.setAttribute('aria-label', input.placeholder);
    sample.hidden = settings.hidden = kind() !== 'appearance';
    if (observing !== adapter.getChart()) {
      unobserve?.();
      observing = adapter.getChart();
      const stop = [observing.renderer.onConfigChanged(showSample), ws.on('cell:active', () => queueMicrotask(refresh))];
      unobserve = () => stop.forEach(off => off());
    }
    showSample();
    note.textContent = kind() === 'appearance' ? '修改主图设置后，可在下方缩放、拖动模拟 K 线，查看配色、网格和价格标签。'
      : kind() === 'studies' ? '保存或套用当前图格的指标。品种、周期、对比和 Pine 脚本保持不变。后端指标仅用于主图。'
      : '保存每格的品种、周期、样式、指标、焦点，以及时区、图格比例、常用工具和侧栏设置。绘图与脚本不导出。仅实时模式恢复品种对比。';
    submit.disabled = !meta || loading;
    load.disabled = loading;
    list.replaceChildren();
    if (!profiles().length) list.append(node('p', '暂无本地' + label(), 'muted-note'));
    for (const preset of profiles()) {
      const current = () => !retired && !loading && profiles().includes(preset);
      const open = button(kind() === 'workspace' ? '打开' : '套用', async () => {
        if (!current()) return;
        if ('config' in preset) {
          adapter.setThemePreset(preset.theme);
          adapter.getChart().renderer.applyConfig(preset.config);
          notify('已套用外观「' + preset.name + '」');
        } else if ('market' in preset) await restore(preset, false);
        else await applyStudy(preset);
      });
      const desc = 'config' in preset ? preset.theme : 'market' in preset ? [formatMarketId(preset.market), preset.timeframe, velaLayoutLabel(preset.layout)].join(' · ')
        : [...preset.indicators.map(i => i.kind.toUpperCase()), ...preset.natives.map(i => i.type)].join(' · ') || '清空当前图格指标';
      const card = item(preset.name, desc, open,
        button('导出', () => { if (current()) download(preset); }),
        button('重命名', () => {
          if (!current()) return;
          const name = prompt(label() + '名称', preset.name)?.trim();
          if (!name || name === preset.name) return;
          if (name.length > 36 || profiles().some(p => p.name === name)) return notify('名称已存在或超过 36 个字符');
          if (kind() === 'studies' && pins.delete(preset.name)) pins.add(name);
          preset.name = name;
          persist();
        }),
        button('删除', () => {
          if (!current() || !confirm('删除' + label() + '「' + preset.name + '」？绘图将保留。')) return;
          if (kind() === 'studies') pins.delete(preset.name);
          profiles().splice(profiles().indexOf(preset), 1);
          persist();
        }));
      if (kind() === 'studies') {
        open.after(button(pins.has(preset.name) ? '取消置顶' : '置顶', () => {
          if (!current()) return;
          if (!pins.delete(preset.name)) pins.add(preset.name);
          persist();
        }));
      }
      if ('config' in preset) card.querySelector('.jt-actions')!.before(previewAppearance(preset));
      for (const btn of card.querySelectorAll('button')) btn.disabled = loading;
      list.append(card);
    }
  }
  form.onsubmit = event => {
    event.preventDefault();
    const meta = adapter.getCurrentSnapshot()?.meta;
    if (!meta || loading || retired) return;
    if (!input.value.trim()) return notify('请输入' + label() + '名称');
    try {
      if (kind() === 'appearance') {
        return store(appearanceSchema.parse({
          name: input.value, theme: adapter.getThemePreset(), config: adapter.getChart().renderer.getConfig(),
        }));
      }
      const studies = studyTemplateSchema.parse(captureStudies(adapter, input.value, deps.getIndicators, kind() === 'studies'));
      store(kind() === 'studies' ? studies : workspaceSchema.parse({
        ...studies, market: meta.market, timeframe: meta.timeframe, layout: adapter.getGridLayout(),
        sync: adapter.getGridSync(), theme: adapter.getThemePreset(), grid: adapter.gridSettings(), preferences: capturePreferences(adapter),
      }));
    } catch { notify('当前配置无法保存，请检查图格、指标与参数'); }
  };
  return {
    root, refresh, hide: interactive.hide, pinned, applyStudy,
    destroy() { retired = true; observer.disconnect(); interactive.hide(); unobserve?.(); tabs.destroy(); },
  };
}
