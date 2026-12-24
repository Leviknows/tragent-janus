import { Vela, toVelaTimeframe } from '@tragent-janus/adapter-vela';
import { TimeframeSchema, TIMEFRAME_MS, type SymbolCatalogEntry as Entry, type Timeframe } from '@tragent-janus/protocol';
import { watchEntries, type Directory } from './hubFeed';
import { node, marketLabel } from './marketHubCompare';
import { marketRows } from './marketHubModel';
import type { MarketHubDeps } from './marketHub';
import historyStyles from './marketHubHistory.css?inline';

const utc = (ms: number) => new Date(ms).toISOString().slice(0, 19);
const price = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 11 });
type WindowRequest = { entry: Entry; frame: Timeframe; cutoff: number | null };

// A read-only chart and OHLCV table have their own market and clock. They
// share the authenticated data service without registering a second MCP page.
export function createHistoryView(deps: MarketHubDeps, detach?: (options: WindowRequest) => void) {
  const el = node('section', 'mh-history');
  const top = node('div', 'mh-history-tools');
  const search = node('input');
  search.type = 'search';
  search.placeholder = '搜索上市品种';
  search.setAttribute('aria-label', '独立行情搜索');
  const picker = node('select');
  picker.setAttribute('aria-label', '独立行情品种');
  const frame = node('select');
  frame.setAttribute('aria-label', '独立行情周期');
  for (const tf of TimeframeSchema.options) frame.add(new Option(tf, tf));
  const date = node('input');
  date.type = 'datetime-local';
  date.step = '1';
  date.setAttribute('aria-label', '独立截止时间 UTC');
  const status = node('div', 'mh-history-note');
  status.role = 'status';
  const listings = node('div', 'mh-history-note');
  const chartArea = node('div', 'mh-history-chart');
  const summary = node('summary', '', 'K 线明细 · UTC');
  const list = node('details');
  const table = node('table');
  list.append(summary, table);
  el.append(node('style', '', historyStyles), top, listings, status, chartArea, list);
  let visible = false, disposed = false, generation = 0, loading = 0;
  let market: Entry | undefined;
  let directory: Directory | undefined;
  let first: Entry | undefined;
  let chart: Vela | undefined;
  let trigger = 0;
  let cutoff: number | null = null;
  let follow = true;
  let previousClock = '';
  let recentClose = 0;
  const clock = () => deps.getMode() + '/' + deps.getCutoff();
  const current = () => visible && !disposed && el.isConnected;
  const interval = () => TimeframeSchema.parse(frame.value);
  const limit = () => deps.getCutoff() ?? Date.now();

  function action(label: string, fn: () => void) {
    const btn = node('button', '', label);
    btn.type = 'button';
    btn.onclick = () => { if (current()) fn(); };
    return btn;
  }
  const discover = action('上市目录', async () => {
    const token = ++loading;
    discover.disabled = true;
    listings.textContent = '读取上市目录…';
    try {
      const result = await deps.discover();
      if (!current() || token !== loading) return;
      directory = result;
      listings.textContent = result.entries.length + ' 个 USDT 品种 · 仅查询所选品种' +
        (result.missing.length ? ' · 未载入 ' + result.missing.join('、') : '');
      renderOptions();
    } catch {
      if (token === loading && current()) listings.textContent = '上市目录暂不可用，请重试';
    } finally {
      if (token === loading && current()) discover.disabled = false;
    }
  });
  const favorite = action('加入自选', () => {
    if (!market) return;
    const next = new Set(deps.getFavorites());
    if (!next.delete(market.marketId)) next.add(market.marketId);
    deps.onFavoritesChange(next);
    syncFavorite();
  });
  function syncFavorite() {
    const on = !!market && deps.getFavorites().has(market.marketId);
    favorite.setAttribute('aria-pressed', String(on));
    favorite.textContent = on ? '★ 移出自选' : '☆ 加入自选';
    favorite.disabled = !market || cutoff != null;
  }
  const apply = action('按时回放', () => {
    const when = date.valueAsNumber;
    if (!Number.isSafeInteger(when) || when < 0 || when > limit()) {
      status.textContent = '请选择不晚于主图截止时间的 UTC 时间';
      return;
    }
    follow = false;
    cutoff = when;
    void load();
  });
  const reset = action('最新', () => { follow = true; cutoff = deps.getCutoff(); void load(); });
  const back = action('−1 根', () => step(-1));
  const next = action('+1 根', () => step(1));
  const reload = action('刷新', () => void load());
  function step(direction: number) {
    const tf = TIMEFRAME_MS[interval()];
    const time = Math.floor((cutoff ?? recentClose) / tf) * tf + direction * tf;
    follow = false;
    cutoff = Math.max(0, Math.min(time, limit()));
    void load();
  }
  top.append(search, picker, discover, favorite, frame, node('span', '', 'UTC'), date, apply, back, next, reset, reload);
  if (detach) top.append(action('独立窗口', () => {
    if (market) detach({ entry: market, frame: interval(), cutoff });
  }));

  function renderOptions() {
    const entries = new Map(watchEntries(deps.getCatalog(), deps.getFavorites()).map(item => [item.marketId, item]));
    for (const entry of directory?.entries ?? []) entries.set(entry.marketId, entry);
    if (first) entries.set(first.marketId, first);
    if (market) entries.set(market.marketId, market);
    const matches = marketRows([...entries.values()], new Map(), { query: search.value, venue: '', type: '' });
    const selected = matches.find(entry => entry.marketId === market?.marketId);
    const options = matches.slice(0, 100);
    if (selected && !options.includes(selected)) options.unshift(selected);
    picker.replaceChildren(new Option(matches.length ? '选择品种 · ' + matches.length + ' 项' : '无匹配结果', ''),
      ...options.map(item => new Option(item.market.symbol + ' · ' + marketLabel(item), item.marketId)));
    picker.value = selected?.marketId ?? '';
    picker.title = matches.length > 100 ? '显示前 100 项，请输入关键词缩小范围' : '';
    picker.onchange = () => {
      const entry = options.find(row => row.marketId === picker.value);
      if (!current() || !entry) return;
      market = entry;
      void load();
    };
  }
  search.oninput = renderOptions;
  search.onkeydown = event => {
    if (event.key !== 'Enter' || event.isComposing || picker.length < 2) return;
    event.preventDefault();
    picker.selectedIndex = 1;
    picker.dispatchEvent(new Event('change'));
  };
  frame.onchange = () => void load();

  function clear() {
    generation++;
    clearTimeout(trigger);
    chart?.destroy();
    chart = undefined;
    chartArea.replaceChildren();
    table.replaceChildren();
    recentClose = 0;
    back.disabled = next.disabled = true;
    status.textContent = '';
  }

  async function load(poll = false) {
    if (!current() || !market) return;
    if (!poll) clear();
    const token = ++generation;
    const mode = deps.getMode(), key = clock(), target = market, tf = interval(), at = cutoff;
    const valid = () => current() && token === generation && clock() === key;
    const bounded = deps.getCutoff() != null;
    reset.textContent = bounded ? '跟随主图' : '最新';
    discover.hidden = mode !== 'live' || at != null;
    if (discover.hidden) { loading++; directory = undefined; discover.disabled = false; listings.textContent = ''; renderOptions(); }
    syncFavorite();
    date.max = utc(limit());
    if (!poll) date.value = at == null ? '' : utc(at);
    if (mode === 'disconnected') { status.textContent = '行情连接已断开'; return; }
    const text = target.market.symbol + ' · ' + marketLabel(target) + ' · ' + tf;
    if (!poll) status.textContent = text + ' · 读取中…';
    try {
      const snapshot = await deps.getHistory(target.market, tf, at);
      if (!valid()) return;
      const { bars, meta } = snapshot;
      const page = bars.slice(-240), tail = page.at(-1);
      if (!tail) throw new Error('所选时段无可用 K 线');
      if (!chart) {
        const host = node('div');
        chartArea.replaceChildren(host);
        chart = new Vela(host, {
          data: [], timeframe: toVelaTimeframe(tf), locale: 'zh-Hans', volume: true,
          nativeBackend: 'canvas2d', animations: false, drawings: false, live: false,
          theme: document.documentElement.dataset.janusTheme === 'light' ? 'light' : 'dark',
        });
      }
      const range = poll ? chart.getVisibleRange() : null;
      const manual = range && range.to < tail.openMs - TIMEFRAME_MS[tf] && range.from >= page[0]!.openMs;
      await chart.setMarket({
        symbol: target.marketId, timeframe: toVelaTimeframe(tf), force: true,
        data: page.map(({openMs, open, high, low, close, volume}) => ({ time: openMs, open, high, low, close, volume })),
        visibleRange: manual ? range : {
          from: page[Math.max(0, page.length - (chartArea.clientWidth < 500 ? 40 : 96))]!.openMs,
          to: tail.openMs + TIMEFRAME_MS[tf] * 3,
        },
      });
      if (!valid()) return;
      recentClose = tail.closed ? tail.closeMs : tail.openMs;
      if (!poll && at == null) date.value = utc(recentClose);
      back.disabled = recentClose <= 0;
      next.disabled = at == null || at >= limit();
      status.textContent = text + ' · ' + (at == null ? mode === 'offline' ? '模拟数据' : '最新快照' : '回放至 ' + utc(at).replace('T', ' ')) +
        ' · UTC · ' + page.length + ' 根 · ' + meta.snapshotVersion.slice(0, 10) +
        (meta.gaps.length ? ' · 存在数据缺口' : '') + (!tail.closed ? ' · 末根未收盘' : '');
      const header = node('tr');
      for (const name of ['开盘 UTC', '开', '高', '低', '收', '量', '状态']) header.append(node('th', '', name));
      table.replaceChildren(header);
      for (const bar of page.reverse()) {
        const tr = node('tr');
        tr.append(node('td', '', utc(bar.openMs).replace('T', ' ').slice(0, 16)));
        for (const n of [bar.open, bar.high, bar.low, bar.close, bar.volume]) tr.append(node('td', '', price.format(n)));
        tr.append(node('td', '', bar.closed ? '已收盘' : '形成中'));
        table.append(tr);
      }
    } catch (error) {
      if (!valid()) return;
      clear();
      status.textContent = text + ' · ' + (error instanceof Error ? error.message : '读取失败');
    }
    if (current() && clock() === key && mode === 'live' && at == null) {
      trigger = window.setTimeout(() => { if (current()) void load(true); }, 15_000);
    }
  }

  function sync() {
    if (!current()) return;
    if (clock() !== previousClock) {
      previousClock = clock();
      // A custom historical view stays pinned while the parent clock advances.
      // A rewind still caps it immediately, before a fresh request starts.
      cutoff = follow || cutoff == null ? deps.getCutoff() : Math.min(cutoff, limit());
      loading++;
      discover.disabled = false;
      directory = undefined;
      listings.textContent = '';
      renderOptions();
      void load();
    } else syncFavorite();
  }
  function hide() {
    visible = false;
    loading++;
    clear();
    directory = undefined;
    listings.textContent = '';
    discover.disabled = false;
  }
  return {
    el, sync, hide,
    show(entry: Entry, tf: Timeframe = '15m', when = deps.getCutoff()) {
      if (disposed) return;
      visible = true;
      market = first = entry;
      frame.value = tf;
      cutoff = when;
      follow = when === deps.getCutoff();
      previousClock = clock();
      search.value = '';
      renderOptions();
      void load();
    },
    destroy() { disposed = true; hide(); el.remove(); },
  };
}

// No connection parameters or commands in the popup URL.
// Its document belongs to this workbench and its display is retired on pagehide.
export function createHistoryWindow(deps: MarketHubDeps) {
  let child: Window | undefined;
  let view: ReturnType<typeof createHistoryView> | undefined;
  function destroy() {
    view?.destroy();
    view = undefined;
    if (child && !child.closed) child.close();
    child = undefined;
  }
  return {
    open({ entry, frame, cutoff }: WindowRequest) {
      if (child && !child.closed && view) { child.focus(); view.show(entry, frame, cutoff); return; }
      const popup = window.open('about:blank', '_blank', 'popup,width=1040,height=720');
      if (!popup) return deps.notify('浏览器阻止了新窗口，仍可在此查看独立行情');
      child = popup;
      popup.opener = null;
      popup.document.title = 'Janus · 独立行情';
      const shell = popup.document.body;
      shell.style.cssText = 'margin:0;height:100dvh;display:flex;font:13px -apple-system,sans-serif';
      const light = document.documentElement.dataset.janusTheme === 'light';
      shell.style.background = light ? '#fff' : '#17181d';
      shell.style.color = light ? '#202024' : '#e8e9ec';
      shell.style.colorScheme = light ? 'light' : 'dark';
      view = createHistoryView(deps);
      shell.append(view.el);
      popup.addEventListener('pagehide', () => {
        if (child !== popup) return;
        view?.destroy();
        view = undefined;
        child = undefined;
      }, { once: true });
      view.show(entry, frame, cutoff);
    },
    sync: () => view?.sync(), destroy,
  };
}
