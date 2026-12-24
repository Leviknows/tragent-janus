import { createHistoryView, createHistoryWindow } from './marketHubHistory';
import { createDetails } from './marketHubDetails';
import { watchEntries, type HubFeed } from './hubFeed';
import { createButton } from '@luxalgo/vela-ui/button';
import { createInput } from '@luxalgo/vela-ui/input';
import { createLineChart } from '@luxalgo/vela-ui/line-chart';
import { createSortButton } from '@luxalgo/vela-ui/sort-button';
import { createToggleGroup } from '@luxalgo/vela-ui/toggle-group';
import { createTreemap, type TreemapItem } from '@luxalgo/vela-ui/treemap';
import { Dialog, extractBaseAsset, resolveAssetIconDataUri, resolveVenueIconDataUri } from '@tragent-janus/adapter-vela';
import { TIMEFRAME_MS, type Bar, type MarketRef, type SymbolCatalogEntry as Entry } from '@tragent-janus/protocol';
import { amplitude, breadth, closedPrices, dailySeries, marketRows, moveBucket, turnoverDetail, type HubFilter, type QuoteMap } from './marketHubModel';
import { createComparison, marketLabel, maxComparisons, node, percent, shortDate, tint } from './marketHubCompare';
import { createResearch } from './marketHubResearch';
import './marketHub.css';

export interface MarketHubDeps {
  getHost(): HTMLElement;
  getCatalog(): readonly Entry[];
  getFavorites(): ReadonlySet<string>;
  onFavoritesChange(next: Set<string>): void;
  getActiveId(): string;
  onSelect(market: MarketRef): Promise<void>;
  getMode(): 'offline' | 'live' | 'replay' | 'disconnected';
  discover: HubFeed['discover'];
  getHistory: HubFeed['getHistory'];
  getCutoff(): number | null;
  getDailyBars(market: MarketRef, extended?: boolean): Promise<readonly Bar[]>;
  notify(message: string): void;
}

const status = {
  offline: '离线演示 · 模拟数据', live: '本机桥 · 24 小时',
  replay: '回放中 · 行情和对比已暂停', disconnected: '本机桥已断开 · 行情已暂停',
};
const price = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 10 });
const volume = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
const number = (value?: number) => value == null ? '—' : price.format(value);

function image(src: string, size: number) {
  const img = node('img');
  img.alt = '';
  img.width = img.height = size;
  img.src = src;
  return img;
}

function filterSelect(label: string, options: Record<string, string>, change: () => void) {
  const select = node('select', 'mh-select');
  select.setAttribute('aria-label', label);
  for (const [value, text] of Object.entries(options)) select.add(new Option(text, value));
  select.onchange = () => change();
  return select;
}

function createView(deps: MarketHubDeps, getQuotes: () => QuoteMap, onClose: () => void,
  popup: ReturnType<typeof createHistoryWindow>) {
  const instruments = () => deps.getMode() === 'offline' ? deps.getCatalog() : watchEntries(deps.getCatalog(), deps.getFavorites());
  const detached = createHistoryView(deps, popup.open);
  const root = node('div', 'mh-root');
  const dialog = new Dialog({
    title: '行情 Hub', host: deps.getHost(), className: 'janus-hub-panel', flush: true, align: 'center',
    dimBackdrop: true, closeOnBackdrop: true, content: root,
    initialFocusEl: () => search.input, onOpenChange(open) { if (!open) queueMicrotask(onClose); },
  });
  const badge = node('span', 'mh-status');
  badge.role = 'status';
  dialog.titleEl.append(badge);

  let active = deps.getActiveId();
  let chosen = active;
  let rows: Entry[] = [];
  let sort: HubFilter['sort'];
  let mode = deps.getMode();
  let view = 'table';
  let zoom = '';
  let disposed = false;
  let historyTimer = 0;
  let rolloverTimer = 0;
  let generation = 0;
  let pending = 0;
  const history = new Map<string, Map<number, number> | null>();
  const extended = new Map<string, readonly Bar[] | null>();
  const loading = new Set<string>();
  const comparisons = new Set<string>();
  const allowsData = () => mode === 'live' || mode === 'offline';
  const selected = () => rows.find(item => item.marketId === chosen);
  const compared = () => [...comparisons].flatMap(id => instruments().filter(item => item.marketId === id));

  const bar = node('div', 'mh-bar');
  const pages = createToggleGroup({
    label: '行情视图', items: [
      { value: 'table', label: '行情列表' }, { value: 'map', label: '热力图' },
      { value: 'study', label: '品种研究' }, { value: 'compare', label: '收益对比' },
      { value: 'history', label: '独立行情' },
    ],
    onValueChange: switchView,
  });
  const filters = node('div', 'mh-filters');
  const search = createInput({ type: 'search', size: 'sm', placeholder: '搜索品种或名称', fill: true });
  search.input.oninput = () => refresh();
  search.input.setAttribute('aria-label', '在行情 Hub 搜索');
  const scope = createToggleGroup({
    label: '行情范围', size: 'sm',
    items: [{ value: 'all', label: '多市场' }, { value: 'stars', label: '自选' }], onValueChange: () => refresh(),
  });
  const venue = filterSelect('交易所', { '': '全部交易所', binance: 'Binance', okx: 'OKX' }, refresh);
  const type = filterSelect('市场类型', { '': '全部类型', spot: '现货', perp: '永续' }, refresh);
  filters.append(scope.el, search.el, venue, type);
  bar.append(pages.el, filters);

  const stats = node('div', 'mh-breadth');
  const total = node('span');
  const median = node('strong');
  const strip = node('div', 'mh-strip');
  const segments = ['up', 'flat', 'down'].map(tone => {
    const segment = node('span'), count = node('span');
    segment.dataset.tone = count.dataset.tone = tone;
    strip.append(segment);
    return { segment, count };
  });
  stats.append(total, strip, ...segments.map(x => x.count), node('span', 'mh-median', '涨跌中位数'), median);

  const body = node('div', 'mh-body');
  const list = node('div', 'mh-table');
  const columns = node('div', 'mh-columns');
  const sortButtons = ([
    ['symbol', '交易品种'], ['last', '最新价'], ['changePercent', '24h 涨跌'], ['amplitude', '24h 振幅'],
  ] as const).map(([key, label]) => createSortButton({
    label, align: key === 'symbol' ? 'start' : 'end', firstDirection: key === 'symbol' ? 'asc' : 'desc',
    title: key === 'amplitude' ? '24 小时高低价差 ÷ 开盘价' : '按' + label + '排序',
    onSortChange(order) {
      sort = order ? { key, order } : undefined;
      sortButtons.forEach(btn => { if (btn.el.getAttribute('aria-label') !== label) btn.setDirection(null); });
      refresh();
    },
  }));
  columns.append(node('span'), ...sortButtons.map(s => s.el), node('span', '', '主图'));
  const results = node('div');
  list.append(columns, results);
  const map = createTreemap({
    label: '行情热力图，分组数值为涨跌中位数',
    rootLabel: '全部市场', legend: true, drill: true, format: percent,
    onSelect(item) { choose(item.id); },
    onDrill(path) {
      zoom = path.at(-1)?.id ?? '';
      const group = path.at(-1)?.children;
      if (group?.length && !group.some(item => item.id === chosen)) choose(group[0]!.id);
      // The drill replaces the focused group header or breadcrumb.
      if (view === 'map' && document.activeElement === document.body) {
        map.el.querySelector<HTMLElement>('[data-slot="treemap-tile"][data-selected]')?.focus({ preventScroll: true });
      }
    },
  });
  const heat = node('div', 'mh-map');
  const groupBy = createToggleGroup({
    label: '热力图分组', size: 'sm', items: [{ value: 'venue', label: '分市场' }, { value: 'move', label: '分涨跌' }],
    onValueChange: () => refresh(),
  });
  const weightBy = createToggleGroup({
    label: '方块大小', size: 'sm', items: [{ value: 'equal', label: '等面积' }, { value: 'volume', label: '成交额' }],
    onValueChange: () => refresh(),
  });
  const mapTools = node('div', 'mh-study-bar');
  mapTools.append(groupBy.el, weightBy.el);
  const mapNote = node('div', 'mh-note');
  const groupLabel = (item: Entry) => groupBy.values[0] === 'move' ?
    moveBucket(getQuotes().get(item.marketId)?.changePercent) : marketLabel(item);
  heat.append(mapTools, map.el, mapNote);
  const empty = node('div', 'mh-empty');
  const preview = node('aside', 'mh-preview');
  const title = node('div', 'mh-pair');
  const latest = node('strong', 'mh-latest');
  const delta = node('span');
  const time = node('span', 'mh-note');
  const top = node('div', 'mh-top');
  top.append(latest, delta);
  const line = createLineChart({ format: p => shortDate(p.x) + ' · ' + percent(p.y) });
  const chart = node('div', 'mh-mini');
  const chartStatus = node('span', 'mh-note');
  const retry = createButton({ text: '重试', size: 'sm', variant: 'ghost', onClick: retryHistory });
  chart.append(line.el, chartStatus, retry.el);
  const periods = node('div', 'mh-periods');
  const facts = node('div', 'mh-facts');
  const details = createDetails(() => refresh());
  const chartHistory = createButton({
    variant: 'ghost', size: 'sm', text: 'K 线', onClick: () => switchView('history'),
  });
  chartHistory.el.title = '在独立行情查看多周期 K 线';
  const actions = node('div', 'mh-actions');
  const openChart = createButton({
    variant: 'secondary', text: '主图查看', icon: 'style-candles', className: 'mh-primary',
    onClick: () => select(selected()),
  });
  const compare = createButton({
    variant: 'outline', text: '加入对比', icon: 'style-line', onClick: () => {
      if (!comparisons.has(chosen)) {
        if (comparisons.size >= maxComparisons) { switchView('compare'); return; }
        comparisons.add(chosen);
      }
      switchView('compare');
    },
  });
  const favorite = createButton({
    variant: 'favorite', size: 'icon', label: '切换自选', pressed: false,
    onPressedChange: () => toggleStar(chosen),
  });
  actions.append(openChart.el, chartHistory.el, compare.el, favorite.el);
  preview.append(title, top, time, actions, chart, periods, facts, details.el);
  body.append(list, heat, preview);
  const comparison = createComparison({
    items: compared, catalog: () => instruments(), history, retry: retryHistory, select,
    toggle(id) {
      if (comparisons.has(id)) comparisons.delete(id);
      else if (comparisons.size < maxComparisons) comparisons.add(id);
      refresh();
    },
  });
  const study = createResearch({
    favorites: deps.getFavorites, history: extended, update: deps.onFavoritesChange,
    retry: retryHistory, active: () => !disposed && view === 'study' && allowsData() && mode === deps.getMode(),
    openChart: select,
    compare(ids) {
      comparisons.clear();
      ids.forEach(id => comparisons.add(id));
      switchView('compare');
    },
    inspect(item) {
      chosen = item.marketId;
      details.el.open = true;
      switchView('table');
      details.el.querySelector('summary')?.focus({ preventScroll: true });
      details.el.scrollIntoView({ block: 'nearest' });
    },
  });
  const paused = node('div', 'mh-empty');
  root.append(bar, stats, body, empty, comparison.el, study.el, detached.el, paused);

  function toggleStar(id: string) {
    const next = new Set(deps.getFavorites());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    deps.onFavoritesChange(next);
  }

  function select(entry?: Entry) {
    if (!entry || disposed) return;
    dialog.hide();
    void deps.onSelect(entry.market).catch(() => deps.notify('无法切换主图，请稍后再试'));
  }

  function makeRow(entry: Entry) {
    const { marketId: id, market } = entry;
    const row = node('div', 'mh-row');
    const star = createButton({
      variant: 'favorite', size: 'icon-sm', label: '切换自选 ' + id, pressed: false,
      onPressedChange: () => toggleStar(id),
    });
    const pair = node('button', 'mh-pair');
    const desc = node('span');
    const exchange = node('small', '', marketLabel(entry));
    exchange.prepend(image(resolveVenueIconDataUri(market.venue), 12));
    desc.append(node('strong', '', market.symbol), exchange);
    pair.append(image(resolveAssetIconDataUri(id), 26), desc);
    pair.title = '查看详情 ' + id;
    const last = node('span'), move = node('strong', 'mh-move'), range = node('span');
    const view = createButton({
      variant: 'ghost', size: 'icon-sm', icon: 'style-candles', label: '主图查看 ' + id, onClick: () => select(entry),
    });
    view.el.title = '主图查看';
    row.append(star.el, pair, last, move, range, view.el);
    row.onclick = event => {
      if (!event.composedPath().includes(star.el) && !event.composedPath().includes(view.el)) choose(id);
    };
    function update() {
      const quote = getQuotes().get(id);
      const amp = amplitude(quote);
      row.classList.toggle('is-active', id === chosen);
      pair.setAttribute('aria-pressed', String(id === chosen));
      pair.tabIndex = id === chosen ? 0 : -1;
      star.el.tabIndex = view.el.tabIndex = pair.tabIndex;
      star.setPressed(deps.getFavorites().has(id));
      star.el.title = star.pressed ? '移出自选' : '加入自选';
      last.textContent = number(quote?.last);
      tint(move, quote?.changePercent);
      range.textContent = amp == null ? '—' : amp.toFixed(2) + '%';
    }
    return { row, pair, update };
  }

  const cells = new Map<string, ReturnType<typeof makeRow>>();
  let mapIds = '';
  function renderList() {
    const visible = new Set(rows.map(item => item.marketId));
    for (const [id, cell] of cells) {
      if (!visible.has(id)) { cell.row.remove(); cells.delete(id); }
    }
    const focus = document.activeElement;
    rows.forEach((entry, i) => {
      let cell = cells.get(entry.marketId);
      if (!cell) cells.set(entry.marketId, cell = makeRow(entry));
      cell.update();
      const current = results.children[i] ?? null;
      if (current !== cell.row) {
        if (cell.row.isConnected && 'moveBefore' in results && typeof results.moveBefore === 'function') results.moveBefore(cell.row, current);
        else results.insertBefore(cell.row, current);
      }
    });
    if (focus instanceof HTMLElement && results.contains(focus) && document.activeElement !== focus) {
      focus.focus({ preventScroll: true });
    }
  }

  function renderMap() {
    const weighted = weightBy.values[0] === 'volume';
    const groups = new Map<string, TreemapItem[]>();
    let count = 0, estimates = 0;
    rows.forEach(entry => {
      const label = groupLabel(entry);
      const amount = weighted ? turnoverDetail(getQuotes().get(entry.marketId)) : undefined;
      const weight = weighted ? amount?.value : 1;
      if (weight == null || weight <= 0) return;
      if (amount?.estimated) estimates++;
      if (!groups.has(label)) groups.set(label, []);
      const symbol = extractBaseAsset(entry.marketId);
      const title = groupBy.values[0] === 'move' ? symbol + ' · ' + marketLabel(entry) : symbol;
      groups.get(label)!.push({ id: entry.marketId, label: (amount?.estimated ? '≈ ' : '') + title, weight });
      count++;
    });
    const ids = JSON.stringify([...groups]);
    if (ids !== mapIds) {
      mapIds = ids;
      map.setData([...groups].map(([label, children]) => ({ id: label, label, children })));
    }
    map.el.hidden = !count;
    const weights = '24h 成交额 · USDT · 交易所提供 ' + (count - estimates) + ' 个' +
      (estimates ? ' · 估算 ' + estimates + ' 个（≈ 基础币成交量 × 最新价）' : '') +
      (count < rows.length ? ' · 未计入 ' + (rows.length - count) + ' 个（非 USDT、缺量或为零）' : '');
    mapNote.textContent = (weighted ? weights : '等面积') + (count ? ' · 点击分组放大，显示涨跌中位数' : ' · 无可用成交额');
    const item = selected();
    if (zoom && item && groupLabel(item) !== zoom) map.drillTo(null);
    map.setValues(new Map(rows.map(({ marketId }) => [marketId, getQuotes().get(marketId)?.changePercent ?? null])));
    map.setSelected(chosen);
  }

  function previewHistory() {
    const data = history.get(chosen);
    details.el.hidden = !allowsData();
    details.render(extended.get(chosen));
    const end = data?.size ? Math.max(...data.keys()) : 0;
    const series = dailySeries(data ?? new Map(), end, 30);
    const ready = allowsData() && !series.gains.includes(null);
    line.el.hidden = !ready;
    line.setData(ready ? series.gains.map((y, i) => ({ x: series.start + i * TIMEFRAME_MS['1d'], y: y! })) : []);
    const cutoff = end ? ' · 截至 ' + shortDate(end) + ' UTC' : '';
    chartStatus.textContent = !allowsData() ? status[mode] : ready ? '近 30 日' + cutoff :
      data === undefined ? '正在加载日线…' : data === null ? '暂时无法获取日线' : '连续日线不足 31 根' + cutoff;
    retry.el.hidden = data !== null && (!details.el.open || extended.get(chosen) !== null);
    periods.replaceChildren(...[7, 30, 90].map(days => {
      const metric = node('div');
      const value = node('strong');
      tint(value, data ? dailySeries(data, end, days).gain : null);
      metric.append(node('span', 'mh-note', days + ' 日'), value);
      return metric;
    }));
  }

  function renderPreview() {
    const item = selected();
    if (!item) {
      latest.textContent = delta.textContent = time.textContent = '';
      facts.replaceChildren();
      return;
    }
    const quote = getQuotes().get(chosen);
    const base = extractBaseAsset(chosen);
    const desc = node('div');
    desc.append(node('strong', '', item.market.symbol), node('small', '', marketLabel(item)));
    title.replaceChildren(image(resolveAssetIconDataUri(chosen), 36), desc);
    latest.textContent = number(quote?.last);
    tint(delta, quote?.changePercent);
    time.textContent = quote && Number.isFinite(new Date(quote.timeMs).getTime())
      ? '更新于 ' + new Date(quote.timeMs).toISOString().slice(5, 19).replace('T', ' ') + ' UTC'
      : allowsData() ? '暂无报价' : status[mode];
    favorite.setPressed(deps.getFavorites().has(chosen));
    favorite.el.title = favorite.pressed ? '移出自选' : '加入自选';
    compare.setDisabled(!allowsData());
    compare.setText(comparisons.has(chosen) ? '查看对比' : comparisons.size >= maxComparisons ? '管理对比' : '加入对比');
    const unit = item.market.venue === 'okx' && item.market.marketType === 'perp' ? '张' : base;
    const amount = turnoverDetail(quote);
    facts.replaceChildren();
    for (const [label, value] of [
      ['24h 开盘', number(quote?.open)], ['24h 最高', number(quote?.high)], ['24h 最低', number(quote?.low)],
      ['24h 成交量 · ' + unit, quote?.volume == null ? '—' : volume.format(quote.volume)],
      ['24h 成交额 · USDT', amount ? (amount.estimated ? '估算 ≈ ' : '') + number(amount.value) : '—'],
    ] as const) facts.append(node('span', 'mh-note', label), node('span', '', value));
  }

  // Fetch longer histories only for explicit research or comparison, two
  // requests at a time. Leaving the view stops new requests.
  function pumpHistory() {
    if (historyTimer || disposed || !allowsData() || mode !== deps.getMode()) return;
    if (view === 'history') return;
    const long = view === 'study' || view === 'compare' || details.el.open;
    const targets = view === 'study' ? study.targets() : view === 'compare' ? compared() :
      rows.filter(item => item.marketId === chosen);
    for (const item of targets) {
      const id = item.marketId;
      if (pending >= 2 || (long ? extended : history).has(id) || loading.has(id)) continue;
      const token = generation;
      loading.add(id);
      pending++;
      void deps.getDailyBars(item.market, long).catch(() => null).then(data => {
        pending--;
        if (disposed) return;
        if (token === generation && mode === deps.getMode()) {
          loading.delete(id);
          if (long) extended.set(id, data);
          history.set(id, data && closedPrices(data));
          if (view === 'compare') comparison.render();
          else if (view === 'study') study.render();
          else if (chosen === id) previewHistory();
        }
        // Limit long watchlists to two starts per second. The exchange's
        // shared budget must remain available to the live chart.
        if (!historyTimer) historyTimer = window.setTimeout(() => { historyTimer = 0; pumpHistory(); },
          view === 'study' && mode === 'live' ? 1000 : 0);
      });
    }
  }

  function retryHistory() {
    for (const [id, data] of extended) if (!data) extended.delete(id);
    for (const [id, data] of history) if (!data) history.delete(id);
    refresh();
  }

  function resetHistory() {
    generation++;
    history.clear();
    extended.clear();
    loading.clear();
    clearTimeout(historyTimer);
    historyTimer = 0;
    clearTimeout(rolloverTimer);
    if (mode !== 'live') return;
    // The feed caches daily reads for a minute. Wait out any pre-close hit,
    // including when the dialog was opened in the first minute of the UTC day.
    const day = TIMEFRAME_MS['1d'];
    const wait = 61_000 - (Date.now() % day);
    rolloverTimer = window.setTimeout(() => {
      if (disposed || mode !== deps.getMode()) return;
      resetHistory();
      refresh();
    }, wait > 0 ? wait : day + wait);
  }

  function choose(id: string) {
    chosen = id;
    refresh();
  }

  function switchView(next: string) {
    if (disposed || next === view) return;
    if (view === 'history') detached.hide();
    view = next;
    pages.setValue(view);
    if (view === 'compare' && comparisons.size < 2) {
      const add = (entry?: Entry) => { if (entry && comparisons.size < 2) comparisons.add(entry.marketId); };
      add(selected());
      add(instruments().find(e => e.marketId === active));
      const first = compared()[0];
      add(instruments().find(e => e.marketId !== first?.marketId && e.market.venue === first?.market.venue &&
        e.market.marketType === first.market.marketType));
      for (const item of instruments()) add(item);
    }
    refresh();
    if (view === 'history') {
      const entry = selected() ?? instruments().find(e => e.marketId === active) ?? instruments()[0];
      if (entry) detached.show(entry);
    }
  }

  function refresh(onlyQuotes = false) {
    if (disposed) return;
    const next = deps.getMode();
    if (mode !== next) {
      mode = next;
      resetHistory();
      onlyQuotes = false;
      comparison.clear();
      study.clear();
      renderPreview();
      previewHistory();
      map.setData([]);
      mapNote.textContent = '';
      mapIds = '';
      for (const tip of root.querySelectorAll<HTMLElement>('[data-slot="line-chart-tip"], [data-slot="treemap-tip"]')) {
        tip.hidden = true;
        tip.replaceChildren();
      }
      total.textContent = median.textContent = '';
      for (const { segment, count } of segments) {
        count.textContent = '';
        segment.style.flex = '0';
      }
      results.replaceChildren();
      cells.clear();
    }
    if (active !== deps.getActiveId()) chosen = active = deps.getActiveId();
    if (!onlyQuotes) {
      badge.textContent = status[mode];
      badge.dataset.mode = mode;
      for (const id of comparisons) if (!instruments().some(e => e.marketId === id)) comparisons.delete(id);
    }
    detached.el.hidden = view !== 'history';
    if (view === 'history') {
      filters.hidden = stats.hidden = body.hidden = empty.hidden = study.el.hidden =
        comparison.el.hidden = paused.hidden = true;
      badge.textContent = mode === 'offline' ? status.offline : mode === 'replay'
        ? '只读 · 截止时间受主图回放限制' : mode === 'disconnected' ? status.disconnected : '只读 · 独立周期与回放';
      detached.sync();
      return;
    }
    badge.textContent = status[mode];
    const comparing = view === 'compare';
    const studying = view === 'study';
    filters.hidden = comparing;
    stats.hidden = comparing || studying;
    study.el.hidden = !studying || !allowsData();
    comparison.el.hidden = !comparing || !allowsData();
    paused.hidden = (!comparing && !studying) || allowsData();
    paused.textContent = status[mode];
    const filtered = () => marketRows(instruments(), getQuotes(), {
      query: search.input.value, venue: venue.value, type: type.value,
      favorites: scope.values[0] === 'stars' ? deps.getFavorites() : undefined,
      sort: view === 'table' ? sort : undefined,
    });
    if (comparing || studying) {
      body.hidden = empty.hidden = true;
      if (onlyQuotes || !allowsData()) return;
      if (comparing) comparison.render();
      else study.setRows(filtered());
    } else {
      rows = filtered();
      if (!selected()) chosen = rows[0]?.marketId ?? '';
      body.hidden = !rows.length;
      empty.hidden = !!rows.length;
      empty.textContent = scope.values[0] === 'stars' && !deps.getFavorites().size ?
        '自选列表为空，在多市场中点击星标添加品种' : '没有符合条件的品种';
      const summary = breadth(rows, getQuotes());
      total.textContent = summary.count + ' / ' + rows.length + ' 个品种';
      tint(median, summary.median);
      segments.forEach(({ segment, count }, i) => {
        const n = [summary.up, summary.flat, summary.down][i]!;
        segment.style.flex = String(n);
        count.textContent = ['上涨 ', '平盘 ', '下跌 '][i]! + n;
      });
      list.hidden = view !== 'table';
      heat.hidden = !list.hidden;
      if (view === 'table') renderList();
      else renderMap();
      renderPreview();
      if (onlyQuotes) return;
      previewHistory();
    }
    clearTimeout(historyTimer);
    historyTimer = window.setTimeout(() => { historyTimer = 0; pumpHistory(); }, 160);
  }

  root.onkeydown = event => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || view === 'compare' || view === 'history') return;
    if (event.key === '/' && event.target !== search.input) {
      event.preventDefault();
      search.input.focus();
      return;
    }
    if (view === 'study' || (event.target !== search.input && !results.contains(event.target as Node))) return;
    if (event.key === 'Enter' && (event.target === search.input || event.target === cells.get(chosen)?.pair)) {
      event.preventDefault();
      select(selected());
    } else if (rows.length && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      const offset = event.key === 'ArrowDown' ? 1 : -1;
      const available = view === 'map' && zoom ? rows.filter(item => groupLabel(item) === zoom) : rows;
      if (!available.length) return;
      const i = available.findIndex(row => row.marketId === chosen);
      choose(available[(i + offset + available.length) % available.length]!.marketId);
      if (view !== 'table') return;
      const cell = cells.get(chosen);
      if (event.target !== search.input) cell?.pair.focus();
      cell?.row.scrollIntoView({ block: 'nearest' });
    }
  };

  dialog.show();
  resetHistory();
  refresh();
  return {
    refresh,
    destroy() {
      if (disposed) return;
      disposed = true;
      clearTimeout(historyTimer);
      clearTimeout(rolloverTimer);
      detached.destroy();
      chartHistory.destroy();
      comparison.destroy();
      study.destroy();
      pages.destroy();
      search.destroy();
      scope.destroy();
      retry.destroy();
      openChart.destroy();
      compare.destroy();
      favorite.destroy();
      sortButtons.forEach(button => button.destroy());
      groupBy.destroy();
      weightBy.destroy();
      line.destroy();
      map.destroy();
      dialog.destroy();
    },
  };
}

export function createMarketHub(deps: MarketHubDeps) {
  const popup = createHistoryWindow(deps);
  let current: ReturnType<typeof createView> | undefined;
  let quotes: QuoteMap = new Map();
  let mode = deps.getMode();
  let destroyed = false;
  function sync(next?: QuoteMap) {
    const state = deps.getMode();
    if (state !== mode || state === 'disconnected' || state === 'replay') quotes = new Map();
    if (next && (state === 'live' || state === 'offline')) quotes = next;
    mode = state;
    popup.sync();
    current?.refresh(!!next);
  }
  function close() { current?.destroy(); current = undefined; }
  return {
    open() {
      if (destroyed || current) return;
      sync();
      current = createView(deps, () => quotes, close, popup);
    },
    destroy() { destroyed = true; close(); popup.destroy(); },
    refresh() { sync(); },
    setQuotes(next: QuoteMap) { sync(next); },
  };
}
