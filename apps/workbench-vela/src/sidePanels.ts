import { createContextMenu } from '@luxalgo/vela-ui/context-menu';
import { watchEntries, type HubFeed } from './hubFeed';
import { createWatchColumns, createSessionPanel, quoteValue, type QuoteColumn } from './watchExtras';
import {
  registerIcon, resolveAssetIconDataUri, resolveVenueIconDataUri, type VelaAdapter,
} from '@tragent-janus/adapter-vela';
import {
  formatMarketId, type DrawingIR, type GetMarketAnalysisResponse, type MarketQuote, type MarketRef,
  type SymbolCatalogEntry,
} from '@tragent-janus/protocol';
import { createDrawingPicker } from './drawingPicker';

export interface SidePanelsDeps {
  aiPanelElement: HTMLElement;
  getSession?: HubFeed['getSession'];
  onAsk(id: string): void;
  onSelectMarket: (market: MarketRef) => void;
  getFavorites: () => Set<string>;
  onFavoritesChange: (favorites: Set<string>) => void;
  onToggleDefaultPrivate: (value: boolean) => void;
  onExportDrawings: () => void;
  onImportDrawings: (file: File) => void;
  onOpenMarketHub: () => void;
  onOpenSymbolSearch?: () => void;
}

export interface SidePanelsHandle {
  elements: {
    watchlist: HTMLElement;
    analysis: HTMLElement;
    drawings: HTMLElement;
    ai: HTMLElement;
  };
  mountAll: (adapter: VelaAdapter) => () => void;
  setCatalog: (entries: readonly SymbolCatalogEntry[]) => void;
  setActiveMarket: (market: MarketRef) => void;
  setQuotes: (quotes: ReadonlyMap<string, MarketQuote>) => void;
  setMarketMode: (mode: { offline: boolean; replayActive: boolean; disconnected?: boolean }) => void;
  renderWatchlist: () => void;
  renderAnalysis: (analysis: GetMarketAnalysisResponse | null, message?: string) => void;
  renderDrawings: (adapter: VelaAdapter) => void;
}

let iconsRegistered = false;

export function registerJanusSidebarIcons(): void {
  if (iconsRegistered) return;
  const icon = (path: string) => '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" ' +
    'stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' +
    `<path d="${path}"/></svg>`;
  registerIcon('janus-watchlist', icon('M2 4h5M2 8h7M2 12h12M12 2a2 2 0 1 0 0 4 2 2 0 1 0 0-4Z'));
  registerIcon('janus-analysis', icon('M1.5 8.5H4l2-6 3.5 11 2-7 1 2h2'));
  registerIcon('janus-drawings', icon(
    'M8 1.5 14 4v3c0 3-2 5.5-6 7.5C4 12.5 2 10 2 7V4Z M6 10l.5-2L10 4.5 11.5 6 8 9.5Z',
  ));
  registerIcon('janus-ai', icon('M6.5 3Q7 8 12 8.5 7 9 6.5 14 6 9 1 8.5 6 8 6.5 3ZM12.5 1v4m-2-2h4'));
  registerIcon('janus-alerts', icon('M2 12h12l-1.5-2V7A4.5 4.5 0 0 0 3.5 7v3zM6.5 14a2 2 0 0 0 3 0M8 1v1'));
  registerIcon('janus-flow', icon('M1.5 5h12L10 1.5M14.5 11h-12L6 14.5M3 2v1m10 10v1'));
  registerIcon('janus-tpo', icon('M2 2h4M2 5h8M2 8h12M2 11h7M2 14h3M6 5v6M10 8v.1'));
  registerIcon('janus-depth', icon('M2 2h4v2H2zM2 7h8v2H2zM2 12h12v2H2zM12 2h2v2h-2z'));
  registerIcon('janus-spaces', icon('M1.5 2h13v12h-13zM6 2v12M6 8h8.5'));
  iconsRegistered = true;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label: string, className = '') {
  const node = el('button', className, label);
  node.type = 'button';
  return node;
}

function image(src: string, size: number, className: string) {
  const node = el('img', className);
  node.alt = '';
  node.width = node.height = size;
  node.src = src;
  return node;
}

const filters = [
  ['all', '全部'], ['favorites', '自选'], ['binance', 'Binance'],
  ['okx', 'OKX'], ['spot', '现货'], ['perp', '永续'],
] as const;
const price = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 8 });
const priceFormats = new Map<number, Intl.NumberFormat>();
function quoteFormat(precision?: number) {
  if (precision === undefined) return price;
  let format = priceFormats.get(precision);
  if (!format) {
    format = new Intl.NumberFormat('en-US', { minimumFractionDigits: precision, maximumFractionDigits: precision });
    priceFormats.set(precision, format);
  }
  return format;
}

function createWatchlist(deps: SidePanelsDeps) {
  const root = el('section', 'janus-side-panel janus-watchlist-panel');
  const head = el('div', 'janus-wl-head');
  const search = el('input', 'janus-wl-search');
  search.type = 'search';
  search.autocomplete = 'off';
  search.spellcheck = false;
  search.placeholder = '筛选品种…';
  search.setAttribute('aria-label', '筛选品种');
  search.oninput = renderWatchlist;
  head.append(search);
  if (deps.onOpenSymbolSearch) {
    const open = button('＋', 'janus-wl-open');
    open.setAttribute('aria-label', '搜索品种');
    open.title = '搜索品种';
    open.onclick = () => deps.onOpenSymbolSearch?.();
    head.append(open);
  }

  const hub = button('行情 Hub', 'janus-wl-open');
  hub.onclick = deps.onOpenMarketHub;
  head.append(hub);
  let filter: typeof filters[number][0] = 'all';
  const pills = el('div', 'janus-wl-filters');
  for (const [key, label] of filters) {
    const pill = button(label, 'janus-wl-filter');
    pill.dataset.filter = key;
    pill.onclick = () => {
      filter = key;
      renderWatchlist();
    };
    pills.append(pill);
  }
  const banner = el('p', 'janus-wl-banner');
  banner.role = 'status';
  banner.hidden = true;
  const cols = el('div', 'janus-wl-cols');
  let sortKey: QuoteColumn | 'symbol' | undefined;
  let descending = true;
  const settings = createWatchColumns(root, () => {
    sortKey = undefined;
    renderColumns();
    renderWatchlist();
  });
  function renderColumns() {
    cols.replaceChildren();
    for (const field of ['symbol', ...settings.fields] as const) {
      const sort = button(field === 'symbol' ? '品种' : settings.names[field], 'janus-wl-sort');
      sort.onclick = () => {
        if (sortKey !== field) { sortKey = field; descending = field !== 'symbol'; }
        else if (descending === (field !== 'symbol')) descending = !descending;
        else sortKey = undefined;
        for (const control of cols.children) control.removeAttribute('data-direction');
        if (sortKey) sort.dataset.direction = descending ? '↓' : '↑';
        renderWatchlist();
      };
      cols.append(sort);
    }
  }
  renderColumns();
  const list = el('div', 'janus-wl-list');
  const empty = el('p', 'muted-note', '暂无匹配品种');
  const undo = button('', 'janus-wl-undo');
  const restore = button('', 'janus-wl-restore');
  const hidden = new Set<string>();
  const session = createSessionPanel(deps.getSession);
  undo.hidden = true;
  restore.onclick = () => { hidden.clear(); undo.hidden = true; renderWatchlist(); };
  pills.append(restore);
  root.append(head, pills, banner, settings.element, undo, cols, list, empty, session.element);

  let catalog: readonly SymbolCatalogEntry[] = [];
  let activeId = '';
  let rows: ReturnType<typeof makeRow>[] = [];
  let paused = false;
  let quotes: ReadonlyMap<string, MarketQuote> | undefined;

  let target: SymbolCatalogEntry | undefined;
  let visible = false;
  function toggleFavorite(entry: SymbolCatalogEntry) {
    const next = new Set(deps.getFavorites());
    const id = entry.marketId;
    const removed = next.delete(id);
    if (!removed) next.add(id);
    deps.onFavoritesChange(next);
    undo.textContent = entry.market.symbol + (removed ? ' 已移出自选 · 撤销' : ' 已加入自选 · 撤销');
    undo.hidden = false;
    undo.onclick = () => {
      const updated = new Set(deps.getFavorites());
      if (removed) updated.add(id);
      else updated.delete(id);
      deps.onFavoritesChange(updated);
      undo.hidden = true;
      renderWatchlist();
    };
    renderWatchlist();
  }
  const menu = createContextMenu({
    target: list,
    items(event) {
      const id = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-market-id]')?.dataset.marketId : undefined;
      target = rows.find(row => row.entry.marketId === id)?.entry;
      if (!visible || !target) return null;
      return [
        { id: 'chart', label: '主图查看 ' + target.market.symbol },
        ...(!paused && deps.getSession ? [{ id: 'session', label: '日内详情' }] : []),
        { id: 'star', label: deps.getFavorites().has(target.marketId) ? '移出自选' : '加入自选' },
        { id: 'hide', label: '暂时隐藏' },
      ];
    },
    onSelect(command) {
      const entry = target;
      if (!entry || !visible || !rows.some(row => row.entry.marketId === entry.marketId)) return;
      if (command === 'chart') deps.onSelectMarket(entry.market);
      if (command === 'star') toggleFavorite(entry);
      if (command === 'session' && !paused) {
        session.select(entry);
        session.element.open = true;
      }
      if (command === 'hide') {
        hidden.add(entry.marketId);
        undo.textContent = entry.market.symbol + ' 已隐藏 · 撤销';
        undo.hidden = false;
        undo.onclick = () => { hidden.delete(entry.marketId); undo.hidden = true; renderWatchlist(); };
        renderWatchlist();
      }
    },
  });
  list.onkeydown = event => {
    const index = rows.findIndex(row => event.target === row.symbol);
    if (index === -1) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      rows[index + (event.key === 'ArrowDown' ? 1 : -1)]?.symbol.focus();
    }
  };
  function makeRow(entry: SymbolCatalogEntry) {
    const { marketId, market } = entry;
    const row = el('div', 'janus-wl-row');
    row.dataset.marketId = marketId;
    row.onclick = () => deps.onSelectMarket(market);
    const star = button('', 'janus-wl-fav');
    star.onclick = event => {
      event.stopPropagation();
      toggleFavorite(entry);
    };

    const coin = image(resolveAssetIconDataUri(market.symbol), 20, 'janus-wl-coin');
    const symbol = button('', 'janus-wl-symbol');
    symbol.title = marketId;
    const venue = market.venue === 'binance' ? 'Binance' : 'OKX';
    const type = market.marketType === 'spot' ? '现货' : '永续';
    const tag = el('span', 'janus-wl-tag');
    tag.append(image(resolveVenueIconDataUri(market.venue), 11, 'janus-wl-venue'), `${venue} · ${type}`);
    symbol.append(el('span', 'janus-wl-name', market.symbol), tag);
    const last = el('span', 'janus-wl-price', '—');
    const change = el('span', 'janus-wl-chg', '—');
    row.append(star, coin, symbol, last, change);
    return { entry, row, star, symbol, last, change, formatter: quoteFormat(entry.pricePrecision) };
  }

  function updateQuotes() {
    for (const { entry, last, change, formatter } of rows) {
      const quote = quotes?.get(entry.marketId);
      settings.paint(last, 0, quote, formatter);
      settings.paint(change, 1, quote, formatter);
    }
  }

  function updateActive() {
    for (const { entry, row, symbol } of rows) {
      const active = entry.marketId === activeId;
      row.classList.toggle('is-active', active);
      symbol.setAttribute('aria-current', String(active));
    }
  }

  function renderWatchlist() {
    restore.hidden = !hidden.size;
    restore.textContent = '恢复隐藏 (' + hidden.size + ')';
    for (const pill of pills.querySelectorAll('[data-filter]')) {
      const selected = pill.getAttribute('data-filter') === filter;
      pill.classList.toggle('is-active', selected);
      pill.setAttribute('aria-pressed', String(selected));
    }
    const favorites = deps.getFavorites();
    const query = search.value.trim().toLowerCase();
    const source = paused ? catalog : watchEntries(catalog, favorites);
    const entries = source.filter(({ marketId, market, description, exchange }) => {
      if (hidden.has(marketId)) return false;
      if (filter === 'favorites') {
        if (!favorites.has(marketId)) return false;
      } else if (filter !== 'all' && filter !== market.venue && filter !== market.marketType) return false;
      return !query || `${marketId} ${description} ${exchange}`.toLowerCase().includes(query);
    }).sort((a, b) => {
      if (!sortKey) return Number(favorites.has(b.marketId)) - Number(favorites.has(a.marketId));
      const factor = descending ? -1 : 1;
      if (sortKey === 'symbol') return factor * a.market.symbol.localeCompare(b.market.symbol);
      const left = quoteValue(quotes?.get(a.marketId), sortKey);
      const right = quoteValue(quotes?.get(b.marketId), sortKey);
      if (left == null || right == null) return Number(left == null) - Number(right == null);
      return (left - right) * factor;
    });

    if (rows.length !== entries.length || entries.some((entry, i) => rows[i]?.entry.marketId !== entry.marketId || rows[i]?.entry.pricePrecision !== entry.pricePrecision)) {
      const existing = new Map(rows.map(item => [item.entry, item]));
      const focus = document.activeElement;
      rows = entries.map(entry => existing.get(entry) ?? makeRow(entry));
      list.replaceChildren(...rows.map(item => item.row));
      if (focus instanceof HTMLElement && list.contains(focus)) focus.focus({ preventScroll: true });
    }
    empty.hidden = rows.length > 0;
    for (const { entry, star } of rows) {
      const favorite = favorites.has(entry.marketId);
      star.textContent = favorite ? '★' : '☆';
      star.title = favorite ? '取消自选' : '加入自选';
      star.setAttribute('aria-label', `${star.title} ${entry.marketId}`);
      star.setAttribute('aria-pressed', String(favorite));
      star.classList.toggle('is-active', favorite);
    }
    updateActive();
    updateQuotes();
  }

  renderWatchlist();
  return {
    root, renderWatchlist,
    onShow() { visible = true; session.show(); },
    onHide() { visible = false; session.hide(); target = undefined; menu.close(); },
    dispose() { session.hide(); menu.destroy(); },
    setCatalog(entries: readonly SymbolCatalogEntry[]) {
      catalog = entries;
      renderWatchlist();
    },
    setActiveMarket(market: MarketRef) {
      activeId = formatMarketId(market);
      const selected = catalog.find(item => item.marketId === activeId) ?? watchEntries([], new Set([activeId]))[0];
      session.select(selected);
      updateActive();
    },
    setQuotes(next: ReadonlyMap<string, MarketQuote>) {
      if (paused) return;
      quotes = next;
      if (sortKey && sortKey !== 'symbol') renderWatchlist();
      else updateQuotes();
    },
    setMarketMode({ offline, replayActive, disconnected = false }: { offline: boolean; replayActive: boolean; disconnected?: boolean }) {
      const previous = paused;
      paused = offline || replayActive || disconnected;
      session.pause(paused);
      if (paused) target = undefined;
      banner.hidden = !paused;
      banner.textContent = replayActive ? '回放中已暂停实时报价（防前视）'
        : disconnected ? '本机桥已断开，实时报价已暂停' : offline ? '离线演示模式（连接本机桥查看实时报价）' : '';
      // Drop the live map so neither a filter change nor a resume can resurrect old quotes.
      if (paused) {
        quotes = undefined;
        updateQuotes();
      }
      if (previous !== paused) renderWatchlist();
    },
  };
}

function direction(value: 'neutral' | 'bullish' | 'bearish' | 'up' | 'down') {
  return value === 'neutral' ? '中性' : value === 'bullish' || value === 'up' ? '看涨' : '看跌';
}

function range(low: number, high: number) {
  return `${price.format(low)}–${price.format(high)}`;
}

function analyzer<T>(
  label: string, hits: readonly T[] = [], time: (hit: T) => number,
  summary: (hit: T) => string, detail?: (hit: T) => string,
) {
  const section = el('section', 'janus-ap-section');
  const head = el('div', 'analysis-row');
  const latest = el('span', 'janus-ap-latest', '暂无');
  head.append(el('span', 'badge', `${label} · ${hits.length}`), latest);
  section.append(head);
  if (!hits.length) return section;

  const recent = hits.toSorted((a, b) => time(b) - time(a)).slice(0, 3);
  const list = el('ul', 'janus-ap-recent');
  for (const [index, hit] of recent.entries()) {
    const stamp = new Date(time(hit)).toISOString();
    const text = summary(hit);
    if (index === 0) {
      latest.textContent = text;
      latest.title = stamp;
    }
    const item = el('li');
    const when = el('time', '', stamp.slice(5, 16).replace('T', ' '));
    when.dateTime = stamp;
    when.title = stamp;
    item.append(when, ' ', el('span', '', detail ? `${text} · ${detail(hit)}` : text));
    list.append(item);
  }
  section.append(list);
  return section;
}

function createAnalysis() {
  const root = el('section', 'janus-side-panel janus-analysis-panel');
  const head = el('div', 'section-head janus-ap-head');
  const version = el('span', 'janus-ap-version badge', '—');
  head.append(el('h2', '', 'SMC / 形态结构'), version);
  const replay = el('p', 'muted-note janus-ap-replay', '仅基于回放截止前的已收盘 K 线');
  replay.hidden = true;
  const host = el('div');
  host.id = 'analysis-summary';
  root.append(head, replay, host);

  function renderAnalysis(analysis: GetMarketAnalysisResponse | null, message = '暂无结构分析') {
    version.title = analysis?.meta.snapshotVersion ?? '';
    version.textContent = version.title.slice(0, 12) || '—';
    if (!analysis) {
      host.replaceChildren(el('p', 'muted-note', message));
      return;
    }
    host.replaceChildren(
      analyzer('形态', analysis.candlePatterns, h => h.openMs, h => `${h.name} · ${direction(h.direction)}`),
      analyzer('FVG', analysis.fairValueGaps, h => h.formedOpenMs,
        h => `${direction(h.direction)} · ${h.open ? '未回补' : '已回补'}`, h => range(h.bottom, h.top)),
      analyzer('OB', analysis.orderBlocks, h => h.formedOpenMs,
        h => `${direction(h.kind)} · ${h.active ? '有效' : '已突破'}`, h => range(h.bottom, h.top)),
      analyzer('背离', analysis.divergences, h => h.confirmedOpenMs,
        h => `${h.hidden ? '隐藏' : '常规'} · ${direction(h.kind)}`,
        h => `${price.format(h.priceFrom)} → ${price.format(h.priceTo)}`),
      analyzer('SVP', analysis.sessionVolumeProfiles, h => h.endOpenMs,
        h => `POC ${price.format(h.poc)}`, h => `VA ${range(h.valueAreaLow, h.valueAreaHigh)}`),
    );
  }

  renderAnalysis(null);
  return { root, replay, renderAnalysis };
}

export const kindLabels: Record<DrawingIR['kind'], string> = {
  trend_line: '趋势线', horizontal_line: '水平线', horizontal_ray: '水平射线',
  vertical_line: '垂直线', ray: '射线', extended_line: '延长线',
  parallel_channel: '平行通道', rectangle: '矩形', fib_retracement: '斐波那契回撤',
  fib_extension: '斐波那契扩展', text: '文本', callout: '标注',
  price_range: '价格区间', date_range: '时间区间', risk_reward: '盈亏比', custom: '图形',
};
const authorLabels: Record<DrawingIR['meta']['author'], string> = {
  owner: '本人', agent: 'Agent', mcp: 'MCP',
};

function drawingButton(label: string, paths: readonly string[]) {
  const action = button('', 'row-btn');
  action.setAttribute('aria-label', label);
  action.title = label;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('fill', 'none');
  for (const d of paths) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  action.append(svg);
  return action;
}

function drawingRow(adapter: VelaAdapter, drawing: DrawingIR, ask: SidePanelsDeps['onAsk']) {
  const { id, meta, kind } = drawing;
  const row = el('li', 'drawing-row');
  const main = el('div', 'drawing-main');
  const title = el('div', 'drawing-title');
  title.textContent = [kindLabels[kind], drawing.text?.trim()].filter(Boolean).join(' · ');
  title.title = title.textContent;
  const badges = el('div', 'drawing-meta');
  badges.append(el('span', `badge badge-${meta.author}`, authorLabels[meta.author]));
  if (meta.private) badges.append(el('span', 'badge badge-private', '私密'));
  if (meta.tag) badges.append(el('span', 'badge', meta.tag));
  main.append(title, badges);

  const toggle = drawingButton(meta.private ? '设为公开' : '设为私密', [
    'M4 9h12v8H4z', meta.private ? 'M7 9V6a3 3 0 0 1 6 0v3' : 'M7 9V6a3 3 0 0 1 5.6-1.5',
  ]);
  toggle.title = meta.private ? '设为公开（对 AI 可见）' : '设为私密（仅本人可见）';
  toggle.onclick = () => { adapter.updateDrawing(id, { meta: { private: !meta.private } }); };
  const remove = drawingButton('删除绘图', ['M5 6h10', 'M8 6V4h4v2', 'M7 6v10h6V6']);
  remove.onclick = () => { adapter.removeDrawing(id); };
  row.append(main);
  if (!meta.private && drawing.visible) {
    const action = drawingButton('引用画线询问 AI', ['M3 4h14v10H9l-4 3v-3H3z', 'M7 9h6']);
    action.onclick = () => ask(id);
    row.append(action);
  }
  row.append(toggle, remove);
  return row;
}

function createDrawings(deps: SidePanelsDeps) {
  const root = el('section', 'janus-side-panel janus-drawings-panel');
  const head = el('div', 'section-head janus-dp-head');
  const counts = el('span', 'count-pills');
  const publicCount = el('strong', '', '0');
  publicCount.id = 'public-count';
  const privateCount = el('strong', '', '0');
  privateCount.id = 'private-count';
  counts.append('公开 ', publicCount, ' · 私密 ', privateCount);
  head.append(counts);

  const privacy = button('新建本人画线默认私密', 'janus-dp-default-private');
  privacy.setAttribute('aria-pressed', 'false');
  privacy.onclick = () => deps.onToggleDefaultPrivate(privacy.getAttribute('aria-pressed') !== 'true');
  const actions = el('div', 'drawing-actions');
  const save = button('导出 JSON');
  save.id = 'export';
  save.title = '导出当前品种和周期的全部绘图，含私密草图';
  save.onclick = () => deps.onExportDrawings();
  const load = button('导入 JSON');
  load.id = 'import';
  load.title = '导入当前品种和周期的绘图';
  const file = el('input');
  file.id = 'file';
  file.type = 'file';
  file.accept = '.json,application/json';
  file.hidden = true;
  load.onclick = () => file.click();
  file.onchange = () => {
    const selected = file.files?.[0];
    file.value = '';
    if (selected) deps.onImportDrawings(selected);
  };
  actions.append(save, load, file);
  const warning = el('p', 'muted-note', '隐藏和私密画线均不会分享给 AI。导出文件包含私密草图，请妥善保管。');
  warning.id = 'private-export';
  warning.hidden = true;
  const list = el('ul', 'drawing-list');
  list.id = 'drawing-list';
  const empty = el('p', 'muted-note', '暂无绘图，可使用左侧画线工具或 MCP 工具添加。');
  empty.id = 'drawing-empty';
  const picker = createDrawingPicker();
  root.append(head, picker.root, privacy, actions, warning, list, empty);

  function renderDrawings(adapter: VelaAdapter) {
    picker.bind(adapter);
    const drawings = adapter.getDrawings();
    const count = drawings.filter(d => d.meta.private).length;
    publicCount.textContent = String(drawings.length - count);
    privateCount.textContent = String(count);
    // Export includes private sketches even when the replay cutoff hides them.
    warning.hidden = !count && !adapter.getReplayState().active;
    const isPrivate = adapter.getDefaultOwnerPrivate();
    privacy.setAttribute('aria-pressed', String(isPrivate));
    privacy.classList.toggle('is-active', isPrivate);
    list.replaceChildren(...drawings.map(drawing => drawingRow(adapter, drawing, deps.onAsk)));
    empty.hidden = drawings.length > 0;
  }
  return { root, renderDrawings, dispose: picker.dispose };
}

export function createSidePanels(deps: SidePanelsDeps): SidePanelsHandle {
  const watchlist = createWatchlist(deps);
  const analysis = createAnalysis();
  const drawings = createDrawings(deps);
  const ai = deps.aiPanelElement;
  // Older host markup embeds these two sections in the AI panel. Keep their IDs unique.
  for (const section of ai.querySelectorAll(':scope > .panel-section')) {
    if (section.querySelector(':scope > #analysis-summary, :scope > #drawing-list')) section.remove();
  }
  const elements = { watchlist: watchlist.root, analysis: analysis.root, drawings: drawings.root, ai };

  function mountAll(adapter: VelaAdapter) {
    registerJanusSidebarIcons();
    const panels = [
      { id: 'janus.watchlist', label: '自选行情', icon: 'janus-watchlist', order: 10,
        element: elements.watchlist, minWidth: 250, maxWidth: 440, onShow: watchlist.onShow, onHide: watchlist.onHide },
      { id: 'janus.analysis', label: 'SMC 结构分析', icon: 'janus-analysis', order: 20,
        element: elements.analysis, minWidth: 240, maxWidth: 440 },
      { id: 'janus.drawings', label: '画线归属与隔离', icon: 'janus-drawings', order: 30,
        element: elements.drawings, minWidth: 240, maxWidth: 440, onShow: () => drawings.renderDrawings(adapter) },
      { id: 'janus.ai', label: 'AI 问答 / 工作台状态', icon: 'janus-ai', order: 40,
        element: elements.ai, minWidth: 250, maxWidth: 460 },
    ];
    const unmount = panels.map(spec => adapter.mountSidePanel({ ...spec, width: 300, resizable: true }));
    ai.hidden = false;
    return () => {
      drawings.dispose();
      watchlist.dispose();
      for (const dispose of unmount.splice(0).reverse()) dispose();
    };
  }

  return {
    elements, mountAll,
    setCatalog: watchlist.setCatalog,
    setActiveMarket: watchlist.setActiveMarket,
    setQuotes: watchlist.setQuotes,
    setMarketMode(mode) {
      watchlist.setMarketMode(mode);
      analysis.replay.hidden = !mode.replayActive;
    },
    renderWatchlist: watchlist.renderWatchlist,
    renderAnalysis: analysis.renderAnalysis,
    renderDrawings: drawings.renderDrawings,
  };
}
