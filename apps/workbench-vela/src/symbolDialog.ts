import { watchEntries, type HubFeed } from './hubFeed';
import {
  Dialog, extractBaseAsset, resolveAssetIconDataUri, resolveVenueIconDataUri,
} from '@tragent-janus/adapter-vela';
import {
  formatMarketId, type MarketQuote, type MarketRef, type SymbolCatalogEntry,
} from '@tragent-janus/protocol';

export interface SymbolDialogDeps {
  getHost: () => HTMLElement;
  onSelect: (market: MarketRef) => void;
  getFavorites?: () => Set<string>;
  onFavoritesChange?: (favorites: Set<string>) => void;
  getSession?: HubFeed['getSession'];
  discover?: HubFeed['discover'];
  searchRemote?: (query: string) => Promise<SymbolCatalogEntry[]>;
  onOpenMarketHub?: () => void;
}

interface SymbolMode { offline: boolean; replayActive: boolean; disconnected?: boolean }

export interface SymbolDialogHandle {
  open(seed?: string): void;
  close(): void;
  isOpen(): boolean;
  setCatalog(entries: readonly SymbolCatalogEntry[]): void;
  setCurrentMarket(market: MarketRef): void;
  setQuotes(quotes: ReadonlyMap<string, MarketQuote>): void;
  setMarketMode(mode: SymbolMode): void;
  destroy(): void;
}

export const SYMBOL_FAVS_STORAGE_KEY = 'janus:vela-symbol-favs';

/** Only complete exchange pairs can generate bridge candidates. */
export function pairQuery(input: string) {
  const parts = /^(?:(BINANCE|BINANCE_PERP|OKX|OKX_PERP):)?([A-Z0-9]{1,15}?)[/_-]?(USDT|USDC|USD|BTC|ETH|EUR)([-_]SWAP)?$/
    .exec(input.trim().toUpperCase());
  if (!parts) return '';
  const [, prefix, base, quote, swap] = parts;
  if (swap && prefix && prefix !== 'OKX_PERP') return '';
  return (prefix ? prefix + ':' : '') + base + quote + (swap ? '-SWAP' : '');
}

function matchesPair(entry: SymbolCatalogEntry, query: string) {
  const start = query.indexOf(':') + 1;
  if (start && !entry.marketId.startsWith(query.slice(0, start))) return false;
  if (query.endsWith('-SWAP') && !entry.marketId.startsWith('OKX_PERP:')) return false;
  return entry.market.symbol.replace(/[-_]SWAP$/, '').replace(/[-_]/g, '') === query.slice(start).replace(/-SWAP$/, '');
}

export function createPairSearch(
  search: SymbolDialogDeps['searchRemote'],
  update: (entries: SymbolCatalogEntry[] | null) => void,
) {
  let revision = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function cancel() {
    revision++;
    clearTimeout(timer);
  }
  function schedule(term: string, mode: SymbolMode) {
    cancel();
    const query = pairQuery(term);
    if (!search || !query || mode.offline || mode.replayActive || mode.disconnected) return false;
    const token = revision;
    timer = setTimeout(async () => {
      let candidates: SymbolCatalogEntry[] | null;
      try {
        const results = await search(query);
        candidates = results.filter(entry =>
          entry.marketId === formatMarketId(entry.market) && matchesPair(entry, query));
      } catch { candidates = null; }
      if (token === revision) update(candidates);
    }, 240);
    return true;
  }
  return { cancel, schedule };
}

export function readSymbolFavorites(): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(SYMBOL_FAVS_STORAGE_KEY) ?? '[]');
    if (Array.isArray(saved)) return new Set(saved.filter(id => typeof id === 'string' && id.length > 0));
  } catch { /* Storage may be unavailable or contain invalid JSON. */ }
  return new Set();
}

export function writeSymbolFavorites(favs: ReadonlySet<string>): void {
  try { localStorage.setItem(SYMBOL_FAVS_STORAGE_KEY, JSON.stringify([...favs])); }
  catch { /* Keep the in-memory selection when storage is unavailable. */ }
}

const categories = [
  ['all', '全部'], ['spot', '现货'], ['perp', '永续'], ['favorites', '自选'],
] as const;
const venueNames = { binance: 'Binance', okx: 'OKX' };
const typeNames = { spot: '现货', perp: '永续' };
let listId = 0;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const el = document.createElement(tag);
  el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function button(className: string, text?: string) {
  const el = element('button', className, text);
  el.type = 'button';
  return el;
}

function icon(name: 'search' | 'clear' | 'star' | 'check') {
  const paths = {
    search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
    clear: 'm6 6 12 12M6 18 18 6',
    star: 'm12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21 7 14.2 2 9.3l6.9-1Z',
    check: 'm5 12 4.5 4.5L19 7',
  };
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '18');
  svg.setAttribute('height', '18');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[name]);
  svg.append(path);
  return svg;
}

function image(src: string, size: number, className: string) {
  const img = element('img', className);
  img.alt = '';
  img.width = img.height = size;
  img.src = src;
  return img;
}

function venueLabel(venue: MarketRef['venue']) {
  const label = element('span', 'janus-sd-venue-name');
  label.append(image(resolveVenueIconDataUri(venue), 14, 'janus-sd-venue-icon'), venueNames[venue]);
  return label;
}

function marketType(market: MarketRef) {
  return element('span', 'janus-sd-type', typeNames[market.marketType]);
}

function formatValue(value: number, precision?: number, signed = false) {
  return value.toLocaleString('zh-CN', {
    minimumFractionDigits: precision ?? 2, maximumFractionDigits: precision ?? 12,
    signDisplay: signed ? 'exceptZero' : 'auto',
  });
}

function formatChange({ change, changePercent }: MarketQuote, precision?: number) {
  const amount = change == null ? '' : formatValue(change, precision, true);
  const percent = changePercent == null ? '' : `${formatValue(changePercent, 2, true)}%`;
  return amount && percent ? `${amount} (${percent})` : amount || percent;
}

export function createSymbolDialog(deps: SymbolDialogDeps): SymbolDialogHandle {
  let dialog: Dialog | undefined;
  let opened = false;
  let destroyed = false;
  let catalog: readonly SymbolCatalogEntry[] = [];
  let filtered: SymbolCatalogEntry[] = [];
  let currentMarketId = '';
  let highlightedIndex = -1;
  let activeTab = 0;
  let favorites = deps.getFavorites ? new Set<string>() : readSymbolFavorites();
  let quotes: ReadonlyMap<string, MarketQuote> = new Map();
  let mode: SymbolMode = { offline: true, replayActive: false };
  let listings: SymbolCatalogEntry[] = [], directoryNote = '';
  let attempt = 0, request = 0;
  let quoteTimer: number | undefined;
  let session: Awaited<ReturnType<HubFeed['getSession']>>;
  let sampleId = '';
  let available = new Set<string>();
  let candidates: SymbolCatalogEntry[] = [];
  let pending = false;
  let failed = false;
  const remote = createPairSearch(deps.searchRemote, results => {
    pending = false;
    failed = !results;
    candidates = results ?? [];
    renderList(filtered[highlightedIndex]?.marketId);
  });

  function unverified(id: string) {
    return !available.has(id);
  }

  function search() {
    candidates = [];
    failed = false;
    pending = remote.schedule(searchInput.value, mode);
    renderList();
  }

  const root = element('div', 'janus-symbol-dialog');
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', '品种搜索');
  const head = element('div', 'janus-sd-head');
  const searchRow = element('div', 'janus-sd-search-row');
  const searchInput = element('input', 'janus-sd-search');
  searchInput.type = 'search';
  const placeholder = '搜索品种，如 BTC、ETH、SOL…';
  searchInput.placeholder = placeholder;
  searchInput.spellcheck = false;
  searchInput.autocomplete = 'off';
  searchInput.setAttribute('aria-label', '搜索品种');
  searchInput.setAttribute('role', 'combobox');
  searchInput.setAttribute('aria-autocomplete', 'list');
  const clear = button('janus-sd-clear');
  clear.setAttribute('aria-label', '清空搜索');
  clear.append(icon('clear'));
  searchRow.append(icon('search'), searchInput, clear);
  if (deps.onOpenMarketHub) {
    const hub = button('janus-sd-hub', '行情 Hub');
    hub.onclick = () => {
      close();
      requestAnimationFrame(() => { if (!destroyed && !opened) deps.onOpenMarketHub?.(); });
    };
    searchRow.append(hub);
  }

  const filters = element('div', 'janus-sd-filters');
  const tabs = element('div', 'janus-sd-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', '市场类型');
  const tabButtons = categories.map(([key, label], index) => {
    const tab = button('janus-sd-tab', label);
    tab.dataset.tab = key;
    tab.setAttribute('role', 'tab');
    tab.onclick = () => switchTab(index);
    return tab;
  });
  tabs.append(...tabButtons);
  const venue = element('select', 'janus-sd-venue');
  venue.setAttribute('aria-label', '筛选交易场所');
  for (const [key, label] of Object.entries({ all: '所有交易场所', ...venueNames })) {
    const option = document.createElement('option');
    option.value = key;
    option.textContent = label;
    venue.append(option);
  }
  const directory = button('janus-sd-hub', '上市目录');
  directory.title = '读取 Binance、OKX 现货和永续的 USDT 品种，不订阅全部报价';
  directory.hidden = true;
  function retire() {
    attempt++;
    listings = [];
    directoryNote = '';
    directory.textContent = '上市目录';
    directory.setAttribute('aria-pressed', 'false');
    directory.disabled = false;
    request++;
    clearTimeout(quoteTimer);
    sampleId = '';
    session = undefined;
  }
  directory.onclick = async () => {
    if (!deps.discover || !opened || mode.offline || mode.disconnected || mode.replayActive) return;
    if (listings.length) { retire(); renderList(); return; }
    const token = ++attempt;
    directory.disabled = true;
    directory.textContent = '加载中…';
    try {
      const result = await deps.discover();
      if (attempt !== token || !opened || destroyed) return;
      listings = result.entries;
      directoryNote = result.missing.length ? '目录未载入 · ' + result.missing.join('、') : '交易中 · USDT';
    } catch { if (token === attempt) directoryNote = '上市目录暂不可用'; }
    if (token !== attempt || !opened || destroyed) return;
    directory.disabled = false;
    directory.textContent = listings.length ? '返回精选' : '重试目录';
    directory.setAttribute('aria-pressed', String(!!listings.length));
    renderList(filtered[highlightedIndex]?.marketId);
  };
  filters.append(tabs, venue, directory);
  head.append(searchRow, filters);

  const body = element('div', 'janus-sd-body');
  const listPane = element('div', 'janus-sd-list-pane');
  const list = element('div', 'janus-sd-list');
  list.id = `janus-sd-list-${++listId}`;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', '品种列表');
  searchInput.setAttribute('aria-controls', list.id);
  listPane.append(list);
  const preview = element('div', 'janus-sd-preview');
  const previewHead = element('div', 'janus-sd-preview-head');
  const quoteBox = element('div', 'janus-sd-quote');
  const price = element('span', 'janus-sd-price');
  const change = element('span', 'janus-sd-change');
  const status = element('span', 'janus-sd-status-note');
  quoteBox.append(price, change, status);
  const siblings = element('div', 'janus-sd-siblings');
  const siblingsTitle = element('h3', 'janus-sd-siblings-title', '其他交易形式');
  siblings.append(siblingsTitle);
  preview.append(previewHead, quoteBox, siblings);
  body.append(listPane, preview);

  const footer = element('div', 'janus-sd-footer');
  const hints = element('div', 'janus-sd-hints');
  const shortcuts = [['导航', '↑', '↓'], ['打开图表', '↵'], ['切换焦点', 'Tab'], ['关闭', 'Esc']] as const;
  for (const [label, ...keys] of shortcuts) {
    if (hints.childElementCount) hints.append(' · ');
    const hint = element('span', 'janus-sd-hint');
    for (const key of keys) hint.append(element('kbd', 'janus-sd-key', key));
    hint.append(label);
    hints.append(hint);
  }
  const count = element('span', 'janus-sd-count');
  count.setAttribute('role', 'status');
  footer.append(hints, count);
  root.append(head, body, footer);

  function renderQuote() {
    const entry = filtered[highlightedIndex];
    const { replayActive, offline, disconnected } = mode;
    // Gate the lookup itself and overwrite all live text, including during the dialog's exit animation.
    const quote = !replayActive && !offline && !disconnected && entry && !unverified(entry.marketId)
      ? quotes.get(entry.marketId) : undefined;
    const sample = entry && !replayActive && !offline && !disconnected && !quote && deps.getSession &&
      !unverified(entry.marketId) ? entry.marketId : '';
    if (sample !== sampleId) {
      const token = ++request;
      clearTimeout(quoteTimer);
      session = undefined;
      sampleId = sample;
      if (sample && entry) quoteTimer = window.setTimeout(async () => {
        if (token !== request || !opened || destroyed) return;
        const data = await deps.getSession?.(entry.market).catch(() => undefined);
        if (token !== request || !opened || destroyed) return;
        session = data;
        renderQuote();
      }, 300);
    }
    if (sample && session) {
      const { bar, at } = session;
      price.textContent = formatValue(bar.close, entry?.pricePrecision);
      change.textContent = bar.open > 0 ? formatValue((bar.close / bar.open - 1) * 100, 2, true) + '%' : '';
      change.hidden = !change.textContent;
      change.classList.toggle('is-up', bar.close > bar.open);
      change.classList.toggle('is-down', bar.close < bar.open);
      status.className = 'janus-sd-status-note';
      status.textContent = '日内快照 · ' + new Date(at).toISOString().slice(11, 19) + ' UTC';
      return;
    }
    price.textContent = quote ? formatValue(quote.last, entry?.pricePrecision) : '—';
    change.textContent = quote ? formatChange(quote, entry?.pricePrecision) : '';
    change.hidden = !change.textContent;
    const delta = quote?.change ?? quote?.changePercent ?? 0;
    change.classList.toggle('is-up', delta > 0);
    change.classList.toggle('is-down', delta < 0);
    status.className = quote ? 'janus-sd-live-dot' : 'janus-sd-status-note';
    status.classList.toggle('is-replay', replayActive);
    status.classList.toggle('is-offline', offline && !replayActive);
    status.textContent = replayActive ? '回放中已暂停实时报价'
      : offline ? '离线演示模式（无实时报价）'
      : disconnected ? '本机桥已断开'
      : entry && unverified(entry.marketId) ? '候选交易对尚未核实，打开图表并载入行情后可加入自选。'
      : quote ? '24/7 交易' : sample ? '暂无日内快照' : entry ? '等待实时报价…' : '';
  }

  function renderPreview() {
    const entry = filtered[highlightedIndex];
    previewHead.replaceChildren();
    siblings.replaceChildren(siblingsTitle);
    renderQuote();
    if (entry) {
      const { market, description } = entry;
      const details = element('div', 'janus-sd-preview-main');
      const badge = element('div', 'janus-sd-preview-venue');
      badge.append(venueLabel(market.venue), marketType(market));
      details.append(element('strong', 'janus-sd-preview-ticker', market.symbol),
        element('span', 'janus-sd-preview-desc', description), badge);
      previewHead.append(image(resolveAssetIconDataUri(market.symbol), 40, 'janus-sd-preview-icon'), details);

      const base = extractBaseAsset(market.symbol);
      for (const other of listings.length ? listings : catalog) {
        if (other.marketId === entry.marketId || extractBaseAsset(other.market.symbol) !== base) continue;
        const sibling = button('janus-sd-sibling');
        sibling.dataset.marketId = other.marketId;
        sibling.append(image(resolveAssetIconDataUri(other.market.symbol), 18, 'janus-sd-sibling-icon'),
          element('span', 'janus-sd-sibling-ticker', other.market.symbol),
          marketType(other.market), venueLabel(other.market.venue));
        sibling.onclick = () => select(other.market);
        siblings.append(sibling);
      }
    }
    if (siblings.childElementCount === 1) {
      siblings.append(element('span', 'janus-sd-siblings-empty', '暂无其他交易形式'));
    }
  }

  function highlight(index: number, reveal = true) {
    if (index >= list.childElementCount) appendRows(index + 1);
    const previous = list.children[highlightedIndex];
    previous?.classList.remove('is-highlighted');
    previous?.setAttribute('aria-selected', 'false');
    previous?.querySelector('.janus-sd-fav')?.setAttribute('tabindex', '-1');
    highlightedIndex = index;
    const row = list.children[index];
    if (row) {
      row.classList.add('is-highlighted');
      row.setAttribute('aria-selected', 'true');
      row.querySelector('.janus-sd-fav')?.setAttribute('tabindex', '0');
      searchInput.setAttribute('aria-activedescendant', row.id);
      if (reveal && opened) row.scrollIntoView({ block: 'nearest' });
    } else {
      searchInput.removeAttribute('aria-activedescendant');
    }
    renderPreview();
  }

  function favoriteButton({ market, marketId }: SymbolCatalogEntry) {
    const fav = button('janus-sd-fav');
    fav.tabIndex = -1;
    const star = icon('star');
    fav.append(star);
    function update() {
      const pressed = favorites.has(marketId);
      fav.setAttribute('aria-pressed', String(pressed));
      fav.classList.toggle('is-active', pressed);
      fav.title = pressed ? '移出自选' : '加入自选';
      fav.setAttribute('aria-label', `${market.symbol} ${venueNames[market.venue]} ${typeNames[market.marketType]} ${fav.title}`);
      star.setAttribute('fill', pressed ? 'currentColor' : 'none');
    }
    update();
    if (unverified(marketId)) {
      fav.disabled = true;
      fav.title = '载入行情后可加入自选';
      fav.setAttribute('aria-label', fav.title);
      return fav;
    }
    fav.onclick = event => {
      event.stopPropagation();
      if (!favorites.delete(marketId)) favorites.add(marketId);
      if (!deps.getFavorites) writeSymbolFavorites(favorites);
      if (categories[activeTab]?.[0] === 'favorites') {
        renderList(filtered[highlightedIndex]?.marketId);
      } else {
        update();
      }
      searchInput.focus({ preventScroll: true });
      deps.onFavoritesChange?.(new Set(favorites));
    };
    return fav;
  }

  function createRow(entry: SymbolCatalogEntry, index: number) {
    const { market, marketId, description } = entry;
    const row = element('div', 'janus-sd-row');
    row.id = `${list.id}-${index}`;
    row.dataset.marketId = marketId;
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', 'false');
    const main = element('div', 'janus-sd-row-main');
    main.append(element('strong', 'janus-sd-row-symbol', market.symbol),
      element('span', 'janus-sd-row-desc', unverified(marketId) ? '候选 · 尚未核实' : description));
    const exchange = element('div', 'janus-sd-row-venue');
    exchange.append(venueLabel(market.venue), marketType(market));
    row.append(image(resolveAssetIconDataUri(market.symbol), 28, 'janus-sd-icon'),
      main, exchange, favoriteButton(entry));
    if (marketId === currentMarketId) {
      const check = icon('check');
      check.classList.add('janus-sd-check');
      row.setAttribute('aria-current', 'true');
      row.append(check);
    }
    row.onmousemove = () => {
      if (index !== highlightedIndex) highlight(index, false);
    };
    row.onclick = event => {
      if (!(event.target instanceof Element && event.target.closest('button'))) select(market);
    };
    return row;
  }

  function appendRows(end: number) {
    const n = list.childElementCount;
    list.append(...filtered.slice(n, end).map((item, i) => createRow(item, n + i)));
  }
  list.onscroll = () => {
    if (opened && list.scrollTop + list.clientHeight >= list.scrollHeight - 100) appendRows(list.childElementCount + 80);
  };

  function renderList(preferredId = currentMarketId) {
    const term = searchInput.value.trim().toUpperCase();
    const category = categories[activeTab]![0];
    clear.hidden = !searchInput.value;
    const known = mode.offline ? catalog : watchEntries(catalog, favorites);
    const entries = new Map((listings.length && category !== 'favorites' ? listings : known).map(item => [item.marketId, item]));
    available = new Set(entries.keys());
    if (!listings.length) for (const entry of candidates) if (!entries.has(entry.marketId)) entries.set(entry.marketId, entry);
    const pair = pairQuery(term);
    filtered = [...entries.values()].filter(entry => {
      const { marketId, market, description, exchange } = entry;
      if (venue.value !== 'all' && market.venue !== venue.value) return false;
      if (category === 'favorites' && (!favorites.has(marketId) || unverified(marketId))) return false;
      if (category !== 'all' && category !== 'favorites' && category !== market.marketType) return false;
      if (pair) return matchesPair(entry, pair);
      return !term || `${marketId} ${market.symbol} ${description} ${exchange}`.toUpperCase().includes(term);
    });
    if (term) filtered.sort((a, b) => Number(extractBaseAsset(b.market.symbol) === term) - Number(extractBaseAsset(a.market.symbol) === term));
    count.textContent = (directoryNote ? directoryNote + ' · ' : '') +
      (!listings.length && pending ? '查找交易对…' : !listings.length && failed ? '远程搜索不可用' : filtered.length + ' 个品种');
    list.replaceChildren();
    appendRows(80);
    if (!filtered.length) {
      const empty = category === 'favorites' && !favorites.size ? '暂无自选品种' : pending ? '查找中…'
        : failed ? '无法查询候选交易对' : '未找到匹配的品种';
      const message = element('div', 'janus-sd-empty', empty);
      if (failed) {
        const retry = button('janus-sd-hub', '重试');
        retry.onclick = search;
        message.append(retry);
      }
      list.append(message);
    }
    const index = filtered.findIndex(entry => entry.marketId === preferredId);
    highlight(filtered.length ? Math.max(0, index) : -1);
  }

  function switchTab(index: number) {
    activeTab = (index + tabButtons.length) % tabButtons.length;
    tabButtons.forEach((tab, i) => {
      const active = i === activeTab;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    });
    renderList();
    if (opened) searchInput.focus({ preventScroll: true });
  }

  function close() {
    if (!opened) return;
    remote.cancel();
    retire();
    opened = false;
    dialog?.hide();
  }

  function select(market: MarketRef) {
    if (!opened) return;
    close();
    deps.onSelect(market);
  }

  searchInput.oninput = search;
  clear.onclick = () => {
    searchInput.value = '';
    search();
    searchInput.focus();
  };
  venue.onchange = () => renderList();
  root.onkeydown = event => {
    if (!opened || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.target instanceof HTMLElement && tabs.contains(event.target) &&
        (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault();
      switchTab(activeTab + (event.key === 'ArrowLeft' ? -1 : 1));
      tabButtons[activeTab]?.focus();
    } else if (event.target !== venue) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        if (!filtered.length) return;
        const step = event.key === 'ArrowDown' ? 1 : -1;
        searchInput.focus({ preventScroll: true });
        highlight((highlightedIndex + step + filtered.length) % filtered.length);
      } else if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault();
        const entry = filtered[highlightedIndex];
        if (entry) select(entry.market);
      }
    }
  };

  function open(seed?: string) {
    if (destroyed) return;
    const host = deps.getHost();
    if (!dialog || dialog.positioner.parentElement !== host) {
      dialog?.destroy();
      opened = false;
      dialog = new Dialog({
        title: '品种搜索', host, closeOnInteractOutside: true, flush: true, align: 'center',
        className: 'janus-sd-panel', content: body => body.append(root),
        initialFocusEl: () => searchInput,
        onOpenChange: open => {
          opened = open;
          if (!open) { remote.cancel(); retire(); }
          searchInput.setAttribute('aria-expanded', String(open));
        },
      });
      dialog.panel.append(element('style', 'janus-sd-style', styles));
    }
    if (deps.getFavorites) favorites = new Set(deps.getFavorites());
    searchInput.value = (seed ?? '').toUpperCase();
    venue.value = 'all';
    candidates = [];
    failed = false;
    pending = remote.schedule(searchInput.value, mode);
    switchTab(0);
    if (!opened) {
      opened = true;
      dialog.show();
    }
    requestAnimationFrame(() => {
      if (!opened) return;
      searchInput.focus({ preventScroll: true });
      const end = searchInput.value.length;
      searchInput.setSelectionRange(end, end);
      list.children[highlightedIndex]?.scrollIntoView({ block: 'nearest' });
    });
  }

  return {
    open, close, isOpen: () => opened,
    setCatalog(entries) {
      catalog = entries;
      if (deps.getFavorites) favorites = new Set(deps.getFavorites());
      if (opened) renderList(filtered[highlightedIndex]?.marketId);
    },
    setCurrentMarket(market) {
      const next = formatMarketId(market);
      if (currentMarketId === next) return;
      currentMarketId = next;
      if (opened) renderList();
    },
    setQuotes(next) {
      quotes = next;
      if (opened) renderQuote();
    },
    setMarketMode(next) {
      const changed = mode.offline !== next.offline || mode.replayActive !== next.replayActive ||
        !!mode.disconnected !== !!next.disconnected;
      mode = next;
      if (changed) retire();
      directory.hidden = !deps.discover || mode.offline || mode.replayActive || !!mode.disconnected;
      searchInput.placeholder = deps.searchRemote && !mode.offline && !mode.replayActive && !mode.disconnected
        ? '搜索品种或完整交易对，如 BTC、NEARUSDT' : placeholder;
      if (changed && opened) search();
      else if (opened || mode.offline || mode.replayActive || mode.disconnected) renderQuote();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      retire();
      remote.cancel();
      opened = false;
      dialog?.destroy();
      dialog = undefined;
    },
  };
}

// Layered defaults keep the picker usable before the workbench's unlayered theme overrides load.
const styles = `
@layer vela.ui {
  [data-slot="dialog-content"].janus-sd-panel {
    box-sizing: border-box; width: 860px; height: 640px;
    min-width: 0; max-width: calc(100% - 24px); max-height: calc(100% - 24px);
  }
  .janus-symbol-dialog {
    --janus-sd-edge: var(--vela-border, var(--janus-edge));
    --janus-sd-muted: var(--vela-fg-muted, var(--janus-muted));
    --janus-sd-accent: var(--vela-accent-bright, var(--janus-accent));
    container: janus-sd / inline-size; display: flex; flex-direction: column; flex: 1; min-height: 0;
    color: var(--vela-fg, var(--janus-ink)); line-height: 1.4; font-variant-numeric: tabular-nums;
  }
  .janus-symbol-dialog .janus-sd-filters { flex-wrap: wrap; }
  .janus-symbol-dialog .janus-sd-filters .janus-sd-hub { color: var(--janus-sd-accent); font-size: 12px; padding: 5px; }
  .janus-symbol-dialog .janus-sd-filters .janus-sd-hub[hidden] { display: none; }
  .janus-symbol-dialog * { box-sizing: border-box; }
  .janus-symbol-dialog :is(button, input, select) {
    min-width: 0; font: inherit; color: inherit; border: 0; background: none; padding: 0; margin: 0;
  }
  .janus-symbol-dialog :is(button, select) { cursor: pointer; border-radius: var(--vela-radius-sm, 6px); }
  .janus-symbol-dialog :is(button, select):focus-visible { outline: 2px solid var(--janus-sd-accent); outline-offset: -2px; }
  .janus-symbol-dialog [hidden] { display: none; }
  .janus-sd-search-row, .janus-sd-filters, .janus-sd-tabs, .janus-sd-footer, .janus-sd-hints,
  .janus-sd-preview-head, .janus-sd-preview-venue, .janus-sd-venue-name, .janus-sd-sibling {
    display: flex; align-items: center; gap: 8px;
  }
  .janus-sd-search-row, .janus-sd-filters { padding: 10px 16px; border-bottom: 1px solid var(--janus-sd-edge); }
  .janus-sd-search-row { color: var(--janus-sd-muted); }
  .janus-sd-search-row:focus-within, .janus-sd-check { color: var(--janus-sd-accent); }
  .janus-sd-search-row .janus-sd-search {
    flex: 1; height: 30px; font-size: 16px; outline: none; color: var(--vela-fg-bright, var(--janus-ink));
  }
  .janus-sd-search::placeholder { color: var(--janus-sd-muted); }
  .janus-symbol-dialog .janus-sd-hub {
    height: 30px; padding: 0 10px; white-space: nowrap; font-size: 12px;
    color: var(--janus-sd-accent); background: color-mix(in srgb, currentColor 9%, transparent);
  }
  .janus-symbol-dialog .janus-sd-fav:disabled { opacity: .4; cursor: not-allowed; }
  .janus-sd-search::-webkit-search-cancel-button { display: none; }
  .janus-sd-filters, .janus-sd-footer { justify-content: space-between; }
  .janus-sd-tabs .janus-sd-tab, .janus-sd-filters .janus-sd-venue { height: 30px; padding-inline: 10px; }
  .janus-sd-filters .janus-sd-venue { border: 1px solid var(--janus-sd-edge); background: var(--vela-surface, var(--janus-surface)); }
  .janus-symbol-dialog button:hover, .janus-sd-row:hover { background: var(--vela-hover, var(--janus-tint)); }
  .janus-sd-row[aria-selected="true"], .janus-sd-tabs .janus-sd-tab.is-active {
    background: var(--vela-selected-bg, color-mix(in srgb, var(--janus-sd-accent) 12%, transparent));
  }
  .janus-sd-tabs .janus-sd-tab.is-active { color: var(--janus-sd-accent); font-weight: 600; }
  .janus-sd-body { display: grid; grid-template: minmax(0, 1fr) / minmax(0, 3fr) minmax(0, 2fr); flex: 1; min-height: 0; }
  .janus-sd-list-pane { min-height: 0; }
  .janus-sd-list, .janus-sd-preview { overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; }
  .janus-sd-list { height: 100%; }
  .janus-sd-row {
    display: grid; grid-template-columns: 28px minmax(0, 1fr) auto 28px 18px; align-items: center;
    gap: 10px; padding: 9px 16px; cursor: pointer;
  }
  .janus-sd-row-main, .janus-sd-row-venue, .janus-sd-preview-main, .janus-sd-quote { display: grid; gap: 3px; min-width: 0; }
  .janus-sd-row-main > *, .janus-sd-sibling-ticker { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .janus-sd-row-venue { justify-items: end; font-size: 12px; }
  .janus-sd-venue-name, .janus-sd-preview-venue { gap: 5px; }
  .janus-sd-venue-icon { flex: none; }
  .janus-sd-type, .janus-sd-row-desc, .janus-sd-preview-desc, .janus-sd-siblings-empty,
  .janus-sd-status-note, .janus-sd-footer { font-size: 12px; color: var(--janus-sd-muted); }
  .janus-symbol-dialog :is(.janus-sd-clear, .janus-sd-fav):where(:not([hidden])) {
    width: 28px; height: 28px; display: grid; place-items: center; color: var(--janus-sd-muted);
  }
  .janus-symbol-dialog .janus-sd-fav[aria-pressed="true"] { color: var(--janus-warn); }
  .janus-sd-empty { padding: 32px 12px; text-align: center; color: var(--janus-sd-muted); }
  .janus-sd-preview { padding: 20px; border-inline-start: 1px solid var(--janus-sd-edge); overflow-wrap: anywhere; }
  .janus-sd-preview-head { gap: 12px; }
  .janus-sd-preview-ticker { font-size: 18px; }
  .janus-sd-preview-venue { font-size: 12px; }
  .janus-sd-preview-venue .janus-sd-type, .janus-sd-sibling .janus-sd-type, .janus-sd-key {
    background: var(--vela-hover, var(--janus-tint)); border-radius: 4px; padding: 1px 5px; white-space: nowrap;
  }
  .janus-sd-quote { padding-block: 20px; gap: 6px; }
  .janus-sd-price { font-size: 28px; font-weight: 600; }
  .janus-sd-change.is-up { color: var(--vela-profit, var(--janus-live)); }
  .janus-sd-change.is-down { color: var(--vela-loss, var(--vela-danger)); }
  .janus-sd-live-dot { font-size: 12px; color: var(--janus-sd-muted); }
  .janus-sd-live-dot::before {
    content: ''; display: inline-block; width: 6px; height: 6px; border-radius: 50%;
    margin-inline-end: 6px; background: var(--vela-profit, var(--janus-live));
  }
  .janus-sd-siblings { border-top: 1px solid var(--janus-sd-edge); }
  .janus-sd-siblings-title { margin: 16px 0 8px; font-size: 13px; }
  .janus-sd-siblings .janus-sd-sibling { width: 100%; padding: 9px 4px; font-size: 12px; text-align: start; }
  .janus-sd-sibling-ticker { flex: 1; font-weight: 600; }
  .janus-sd-footer { padding: 12px 16px; border-top: 1px solid var(--janus-sd-edge); }
  .janus-sd-key { margin-inline-end: 4px; font: inherit; border: 1px solid var(--janus-sd-edge); }
  @container janus-sd (max-width: 680px) {
    .janus-sd-body { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) 43%; }
    .janus-sd-preview { border-inline-start: 0; border-top: 1px solid var(--janus-sd-edge); padding: 12px; }
    .janus-sd-filters { flex-wrap: wrap; }
    .janus-sd-hints { display: none; }
    .janus-sd-row { padding-inline: 10px; gap: 6px; }
  }
}
`;
