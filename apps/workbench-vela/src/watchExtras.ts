import type { MarketQuote, SymbolCatalogEntry } from '@tragent-janus/protocol';
import type { HubFeed } from './hubFeed';
import { amplitude, sessionGauge, turnover, turnoverDetail } from './marketHubModel';
import './watchExtras.css';

const names = {
  last: '最新价', changePercent: '24h 涨跌', change: '涨跌额', volume: '成交量',
  high: '24h 最高', low: '24h 最低', amplitude: '振幅', turnover: '成交额',
};
export type QuoteColumn = keyof typeof names;
type Settings = { columns: [QuoteColumn, QuoteColumn]; compact: boolean };
const storage = 'janus:vela-watch-columns:v1';
const compactNum = new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 4 });
export function quoteValue(q: MarketQuote | undefined, field: QuoteColumn) {
  if (field === 'turnover') return turnover(q);
  return field === 'amplitude' ? amplitude(q) : q?.[field];
}

export function readWatchColumns(value: string | null): Settings {
  try {
    const settings: Settings = JSON.parse(value ?? '');
    if (Array.isArray(settings?.columns) && settings.columns.length === 2 &&
        settings.columns.every(col => typeof col === 'string' && Object.hasOwn(names, col)) &&
        settings.columns[0] !== settings.columns[1] && typeof settings.compact === 'boolean') return settings;
  } catch { /* Invalid local preference. */ }
  return { columns: ['last', 'changePercent'], compact: false };
}

export function createWatchColumns(panel: HTMLElement, update: () => void) {
  let raw = null;
  try { raw = localStorage.getItem(storage); } catch { /* Storage disabled. */ }
  const settings = readWatchColumns(raw);
  const element = document.createElement('details');
  element.className = 'janus-wl-settings';
  const summary = document.createElement('summary');
  summary.textContent = '显示列与密度';
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = settings.compact;
  const label = document.createElement('label');
  label.append(input, '紧凑');
  const group = document.createElement('div');
  const selects = settings.columns.map((field, index) => {
    const select = document.createElement('select');
    select.setAttribute('aria-label', index ? '右侧报价列' : '左侧报价列');
    for (const [key, name] of Object.entries(names)) select.add(new Option(name, key));
    select.value = field;
    select.onchange = () => {
      const next = select.value as QuoteColumn;
      const other = index === 0 ? 1 : 0;
      if (next === settings.columns[other]) {
        settings.columns[other] = settings.columns[index]!;
        selects[other]!.value = settings.columns[other];
      }
      settings.columns[index] = next;
      save();
      update();
    };
    return select;
  });
  group.append(...selects, label);
  element.append(summary, group);
  panel.classList.toggle('is-compact', settings.compact);
  input.onchange = () => {
    settings.compact = input.checked;
    panel.classList.toggle('is-compact', settings.compact);
    save();
  };
  function save() {
    try { localStorage.setItem(storage, JSON.stringify(settings)); } catch { /* Session only. */ }
  }
  function paint(cell: HTMLElement, position: number, quote: MarketQuote | undefined, format: Intl.NumberFormat) {
    const key = settings.columns[position]!;
    const amount = key === 'turnover' ? turnoverDetail(quote) : undefined;
    const value = key === 'turnover' ? amount?.value : quoteValue(quote, key);
    const signed = key === 'changePercent' || key === 'change';
    const prefix = amount?.estimated ? '≈' : signed && value && value > 0 ? '+' : '';
    const text = value == null ? '—' : prefix + (key === 'volume' || key === 'turnover' ? compactNum.format(value)
      : key === 'changePercent' || key === 'amplitude' ? value.toFixed(2) + '%' : format.format(value));
    if (cell.textContent !== text) cell.textContent = text;
    cell.title = key === 'turnover'
      ? '24h 成交额 · USDT · ' + (amount?.estimated ? '估算 ' : '') + (value ?? '—')
      : names[key] + ' ' + (key === 'volume' && value != null ? String(value) : text);
    cell.classList.toggle('is-up', signed && (value ?? 0) > 0);
    cell.classList.toggle('is-down', signed && (value ?? 0) < 0);
  }
  return { element, fields: settings.columns, names, paint };
}

export function createSessionPanel(fetchSession: HubFeed['getSession'] | undefined) {
  const element = document.createElement('details');
  element.className = 'janus-wl-session';
  element.hidden = !fetchSession;
  const summary = document.createElement('summary');
  summary.textContent = '日内行情 · UTC';
  const body = document.createElement('div');
  body.setAttribute('aria-live', 'polite');
  element.append(summary, body);
  let current: SymbolCatalogEntry | undefined, visible = false, paused = false, version = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function stop() {
    version++;
    clearTimeout(timer);
  }
  async function refresh() {
    stop();
    const token = version;
    if (!visible || !element.open || !fetchSession || paused || !current) return;
    const market = current;
    const session = await fetchSession(market.market).catch(() => undefined);
    if (version !== token) return;
    const gauge = session && sessionGauge(session.bar, Date.now());
    if (!session || !gauge || session.demo) {
      body.textContent = '暂无 UTC 当日行情';
    } else {
      const { open, low, high, close, volume } = session.bar;
      const value = (n: number) => n.toLocaleString('en-US', { maximumSignificantDigits: 7 });
      const range = document.createElement('progress');
      range.setAttribute('aria-label', '最新价在日内区间的位置');
      range.value = gauge.position ?? 0.5;
      const time = document.createElement('progress');
      time.setAttribute('aria-label', 'UTC 当日进度');
      time.value = gauge.elapsed;
      const price = document.createElement('strong');
      price.textContent = market.market.symbol + '  ' + value(close) + '  ' + (gauge.gain > 0 ? '+' : '') + gauge.gain.toFixed(2) + '%';
      price.className = gauge.gain >= 0 ? 'is-up' : 'is-down';
      const line = (text: string) => Object.assign(document.createElement('div'), { textContent: text });
      body.replaceChildren(price, line('开 ' + value(open) + ' · 量 ' + compactNum.format(volume)),
        range, line('低 ' + value(low) + ' · 高 ' + value(high)), time,
        line('剩余 ' + Math.floor(gauge.remaining / 60) + 'h ' + gauge.remaining % 60 + 'm · ' +
          new Date(session.at).toISOString().slice(11, 19) + ' UTC'));
    }
    timer = setTimeout(refresh, 25_000);
  }
  function select(entry: SymbolCatalogEntry | undefined) {
    if (entry?.marketId === current?.marketId) return;
    current = entry;
    summary.textContent = '日内行情 · ' + (entry?.marketId ?? 'UTC');
    body.textContent = entry ? '加载中…' : '请先选择品种';
    void refresh();
  }
  element.ontoggle = () => void refresh();
  return {
    element, select,
    show() { visible = true; void refresh(); },
    hide() { visible = false; stop(); body.textContent = '加载中…'; },
    pause(value: boolean) {
      if (value === paused) return;
      paused = value;
      element.hidden = paused || !fetchSession;
      body.textContent = '加载中…';
      void refresh();
    },
  };
}
