import { createToggleGroup } from '@luxalgo/vela-ui/toggle-group';
import { formatMarketId, type Bar, type MarketRef, type Timeframe } from '@tragent-janus/protocol';
import { TPO_LETTERS, tpoProfile } from './tpoProfile';
import './tpo.css';

interface TpoDeps {
  getBars(): readonly Bar[];
  getMarket(): MarketRef;
  getTimeframe(): Timeframe;
  getMode(): 'live' | 'offline' | 'replay' | 'disconnected';
}
const state = { live: '已收盘', offline: '离线演示', replay: '回放', disconnected: '已断开 · 保留快照' };
const price = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 11 });
const utc = (ms: number) => new Date(ms).toISOString().slice(5, 16).replace('T', ' ');

function node<K extends keyof HTMLElementTagNameMap>(tag: K, name = '', text = '') {
  const element = document.createElement(tag);
  element.className = name;
  element.textContent = text;
  return element;
}

function renderTable(profile: NonNullable<ReturnType<typeof tpoProfile>>) {
  const { bars, rows, area } = profile;
  const table = node('table');
  table.setAttribute('aria-label', '各价档覆盖的时段');
  const head = table.createTHead().insertRow();
  for (const label of ['档位中点', '时段', '次数']) head.append(node('th', '', label));
  const body = table.createTBody();
  const last = rows.length - 1;
  for (let i = last; i >= 0; i--) {
    const row = rows[i]!;
    const tr = body.insertRow();
    tr.classList.toggle('tp-va', i >= area.from && i <= area.to);
    tr.classList.toggle('tp-poc', i === area.poc);
    const markers = [i === last && 'H', i === profile.open && 'O', i === profile.close && 'C', i === 0 && 'L']
      .filter(Boolean).join('');
    const level = node('th');
    level.scope = 'row';
    level.title = (i === area.poc ? 'POC · ' : '') + price.format(row.low) + ' – ' + price.format(row.high);
    level.append(node('span', 'tp-mark', markers), price.format(row.mid));
    tr.append(level);
    const visits = tr.insertCell();
    for (const index of row.periods) {
      const letter = node('span', 'tp-letter', TPO_LETTERS[index]);
      letter.dataset.index = String(index);
      letter.style.setProperty('--age', (100 * index / Math.max(1, bars.length - 1)).toFixed(1) + '%');
      letter.title = letter.textContent + ' · ' + utc(bars[index]!.openMs) + ' UTC';
      visits.append(letter);
    }
    tr.insertCell().textContent = String(row.periods.length);
  }
  return table;
}

export function createTpo({ getBars, getMarket, getTimeframe, getMode }: TpoDeps) {
  let shown = false;
  let periods = 24;
  let bins = 20;
  let profile: ReturnType<typeof tpoProfile> = null;
  let signature = '';
  let route = '';
  const root = node('section', 'janus-side-panel janus-tpo');
  const top = node('div', 'tp-top');
  const symbol = node('strong');
  const badge = node('span');
  top.append(symbol, badge);
  const windowSize = createToggleGroup({
    label: '分析窗口', size: 'sm', defaultValue: String(periods),
    items: [12, 24, 48].map(n => ({ label: n + '根', value: String(n) })),
    onValueChange: value => { periods = Number(value); refresh(); },
  });
  const resolution = createToggleGroup({
    label: '价格分档', size: 'sm', defaultValue: String(bins),
    items: [12, 20, 32].map(n => ({ label: n + '档', value: String(n) })),
    onValueChange: value => { bins = Number(value); refresh(); },
  });
  const controls = node('div', 'tp-tools');
  controls.append(windowSize.el, resolution.el);
  const dates = node('div', 'tp-dates');
  const summary = node('div', 'tp-summary');
  const levels = node('div', 'tp-levels');
  levels.tabIndex = 0;
  const filter = node('select');
  filter.setAttribute('aria-label', '高亮时段');
  const stats = node('div', 'tp-stats');
  const inspector = node('div', 'tp-inspector');
  inspector.append(filter, stats);
  const hint = node('div', 'tp-hint');
  const notes = node('div', 'tp-notes');
  root.append(top, dates, controls, summary, levels, inspector, hint, notes);

  function highlight() {
    if (!profile) return;
    const index = filter.selectedIndex - 1;
    const period = profile.bars[index];
    levels.classList.toggle('tp-filtered', !!period);
    for (const cell of levels.querySelectorAll<HTMLElement>('.tp-letter')) {
      cell.classList.toggle('tp-selected', Number(cell.dataset.index) === index);
    }
    const { bars, high, low } = profile;
    const open = period?.open ?? bars[0]!.open;
    const close = period?.close ?? bars.at(-1)!.close;
    stats.replaceChildren(...[open, period?.high ?? high, period?.low ?? low, close].map((value, i) =>
      node('span', '', ['开 ', '高 ', '低 ', '收 '][i] + price.format(value))));
  }
  filter.onchange = highlight;
  levels.onclick = event => {
    const index = event.target instanceof HTMLElement ? event.target.dataset.index : null;
    if (index == null) return;
    filter.selectedIndex = filter.selectedIndex === Number(index) + 1 ? 0 : Number(index) + 1;
    highlight();
  };

  function refresh() {
    if (!shown) return;
    const timeframe = getTimeframe();
    const mode = getMode();
    const market = formatMarketId(getMarket()) + ' · ' + timeframe;
    const bars = getBars().filter(bar => bar.closed).slice(-periods);
    // Ignore live updates to the forming candle, including its price and volume.
    const key = JSON.stringify([market, mode, periods, bins, bars]);
    if (signature === key) return;
    signature = key;
    const selected = route === market ? filter.value : '';
    route = market;
    profile = tpoProfile(bars, timeframe, periods, bins);
    symbol.textContent = market;
    badge.textContent = state[mode];
    summary.hidden = levels.hidden = inspector.hidden = !profile;
    if (!profile) {
      summary.replaceChildren();
      levels.replaceChildren();
      stats.replaceChildren();
      filter.replaceChildren();
      dates.textContent = '暂无已收盘 K 线';
      hint.textContent = notes.textContent = '';
      return;
    }
    const { area, val, poc, vah, step, gaps } = profile;
    dates.textContent = utc(bars[0]!.openMs) + ' – ' + utc(bars.at(-1)!.closeMs) + ' UTC';
    if (gaps) dates.append(node('span', 'tp-warning', ' · 跳过 ' + gaps + ' 处时间缺口'));
    summary.replaceChildren(...[val, poc, vah].map((value, i) => {
      const cell = node('div');
      cell.append(node('span', '', ['VAL · 下沿', 'POC · 控制点', 'VAH · 上沿'][i]), node('strong', '', price.format(value)));
      return cell;
    }));
    levels.replaceChildren(renderTable(profile));
    filter.replaceChildren(new Option('全部 ' + bars.length + ' 根', ''),
      ...bars.map((bar, i) => new Option(TPO_LETTERS[i] + ' · ' + utc(bar.openMs), String(bar.openMs))));
    filter.value = selected;
    if (filter.selectedIndex < 0) filter.selectedIndex = 0;
    highlight();
    hint.textContent = '70% 价值区覆盖 ' + area.included + ' / ' + area.total + ' 次 · 档宽 ' + price.format(step) + '（计价币）';
    notes.textContent = '每个字母代表一根已收盘的 ' + timeframe + ' K 线。按高低价区间估算，每档每时段计一次，' +
      '不使用成交量或逐笔数据。POC 取次数最多档的中点。H / L 标记高低，O / C 标记开收。';
  }

  function onHide() {
    shown = false;
    signature = '';
    profile = null;
    levels.replaceChildren();
  }
  return {
    root, refresh, onShow() { shown = true; refresh(); }, onHide,
    destroy() {
      onHide();
      filter.onchange = levels.onclick = null;
      windowSize.destroy();
      resolution.destroy();
    },
  };
}
