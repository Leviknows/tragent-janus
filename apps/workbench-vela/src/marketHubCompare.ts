import { createButton } from '@luxalgo/vela-ui/button';
import { createDataTable } from '@luxalgo/vela-ui/data-table';
import { createToggleGroup } from '@luxalgo/vela-ui/toggle-group';
import { TIMEFRAME_MS, type SymbolCatalogEntry } from '@tragent-janus/protocol';
import { correlation, dailySeries, periodDays, ranks } from './marketHubModel';

export const maxComparisons = 4;
export type PriceHistory = ReadonlyMap<string, Map<number, number> | null>;
export const shortDate = (ms: number) => new Date(ms).toISOString().slice(5, 10).replace('-', '/');
export const percent = (value?: number | null) =>
  value == null ? '—' : (value > 0 ? '+' : '') + value.toFixed(2) + '%';
export function tint(el: HTMLElement, value?: number | null) {
  el.dataset.tone = !value ? 'flat' : value > 0 ? 'up' : 'down';
  el.textContent = percent(value);
}

export function node<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string) {
  const el = document.createElement(tag);
  el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

export function marketLabel({ market }: SymbolCatalogEntry) {
  return (market.venue === 'okx' ? 'OKX' : 'Binance') + (market.marketType === 'spot' ? ' 现货' : ' 永续');
}

const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const day = TIMEFRAME_MS['1d'];
type Result = ReturnType<typeof dailySeries>;

type Zoom = (start: number, end: number) => void;
function plot(lines: Result[], zoom: Zoom) {
  const first = lines[0]!;
  const values = lines.flatMap(s => s.gains).filter((x): x is number => x !== null);
  const low = Math.min(-0.01, ...values);
  const high = Math.max(0.01, ...values);
  const span = high - low;
  const days = first.gains.length - 1;
  const frame = node('div', 'mh-plot');
  const chart = node('div', 'mh-canvas');
  const ticks = Math.min(days, 4);
  for (let i = 0; i <= ticks; i++) {
    const level = node('div', 'mh-level', percent(high - span * i / ticks));
    level.style.top = i * 100 / ticks + '%';
    const stamp = node('span', 'mh-date', shortDate(first.start + Math.round(days * i / ticks) * day));
    stamp.style.left = i * 100 / ticks + '%';
    chart.append(level, stamp);
  }
  const baseline = node('div', 'mh-zero');
  baseline.style.top = 100 * high / span + '%';
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 1000 300');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const legend = node('div', 'mh-readout');
  const stamp = node('time');
  legend.append(stamp);
  const figures = lines.map(({ gains }, index) => {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', gains.map((y, i) =>
      y == null ? '' : (gains[i - 1] == null ? 'M' : 'L') + (1000 * i / days) + ',' + (300 * (high - y) / span),
    ).join(' '));
    path.setAttribute('stroke', 'var(--series-' + index + ')');
    svg.append(path);
    const fig = node('span', 'mh-legend');
    fig.style.setProperty('--series', 'var(--series-' + index + ')');
    legend.append(fig);
    return fig;
  });
  const cursor = node('div', 'mh-cursor');
  const slider = node('input');
  slider.type = 'range';
  slider.min = '0';
  slider.max = slider.value = String(days);
  slider.setAttribute('aria-label', '查看指定日期累计涨跌幅');
  function inspect(index: number) {
    slider.value = String(index);
    cursor.style.left = 100 * index / days + '%';
    stamp.textContent = date(first.start + index * day);
    figures.forEach((fig, i) => { fig.textContent = percent(lines[i]!.gains[index]); });
    slider.setAttribute('aria-valuetext', stamp.textContent + ' ' + figures.map(f => f.textContent).join(' '));
  }
  slider.oninput = () => inspect(slider.valueAsNumber);
  const band = node('div', 'mh-zoom');
  band.hidden = true;
  let start: number | undefined;
  function offset(event: PointerEvent) {
    const rect = slider.getBoundingClientRect();
    return Math.round(Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * days);
  }
  slider.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary) return;
    start = offset(event);
    slider.setPointerCapture(event.pointerId);
  };
  slider.onpointermove = event => {
    const index = offset(event);
    if (event.pointerType === 'mouse') inspect(index);
    if (start == null || !event.isPrimary) return;
    band.hidden = false;
    band.style.left = (100 * Math.min(start, index) / days) + '%';
    band.style.width = (100 * Math.abs(start - index) / days) + '%';
  };
  slider.onpointerup = event => {
    if (start == null || !event.isPrimary) return;
    const index = offset(event), from = Math.min(start, index), to = Math.max(start, index);
    start = undefined;
    band.hidden = true;
    if (to - from >= 2 && to - from < days) zoom(first.start + day * from, first.start + day * to);
  };
  slider.onlostpointercapture = () => { start = undefined; band.hidden = true; };
  slider.onpointerleave = () => { if (document.activeElement !== slider) inspect(days); };
  inspect(days);
  chart.append(baseline, svg, cursor, band, slider);
  frame.append(legend, chart);
  return frame;
}

interface ComparisonDeps {
  items(): SymbolCatalogEntry[];
  catalog(): readonly SymbolCatalogEntry[];
  history: PriceHistory;
  toggle(id: string): void;
  retry(): void;
  select(entry: SymbolCatalogEntry): void;
}

export function createComparison(deps: ComparisonDeps) {
  const el = node('section', 'mh-comparison');
  const tools = node('div', 'mh-compare-tools');
  const add = node('select', 'mh-select');
  add.setAttribute('aria-label', '添加对比品种');
  add.onchange = () => { if (add.value) deps.toggle(add.value); };
  let windowRange: { start: number; end: number } | undefined;
  let seriesKey = '';
  function unzoom() { windowRange = undefined; render(); }
  const display = createToggleGroup({
    label: '对比显示', size: 'sm',
    items: [{ value: 'chart', label: '曲线' }, { value: 'history', label: '逐日数据' }],
    onValueChange: render,
  });
  let destroyTable: (() => void) | undefined;
  const reset = createButton({ variant: 'outline', size: 'sm', text: '还原区间', onClick: unzoom });
  const period = createToggleGroup({
    label: '收益对比区间', defaultValue: '30', size: 'sm',
    items: [
      ...[7, 30, 90].map(n => ({ value: String(n), label: n + ' 日' })),
      { value: 'half', label: '6 个月' }, { value: 'ytd', label: '年初至今' }, { value: 'year', label: '1 年' },
    ],
    onValueChange: unzoom,
  });
  const retry = createButton({ variant: 'ghost', size: 'sm', text: '重试', onClick: deps.retry });
  tools.append(add, period.el, display.el, reset.el, retry.el);
  const summary = node('div', 'mh-summary');
  const graph = node('div');
  graph.ondblclick = () => { if (windowRange && display.values[0] === 'chart') unzoom(); };
  graph.onkeydown = event => {
    if (event.key !== 'Escape' || !windowRange) return;
    event.stopPropagation();
    unzoom();
  };
  const note = node('div', 'mh-note');
  el.append(tools, summary, graph, note);

  function clear() {
    windowRange = undefined;
    destroyTable?.();
    destroyTable = undefined;
    summary.replaceChildren();
    graph.replaceChildren();
    note.textContent = '';
  }

  function render() {
    const focus = document.activeElement;
    const restore = focus instanceof HTMLElement && (summary.contains(focus) || graph.contains(focus)) ? focus : null;
    const items = deps.items();
    const nextKey = JSON.stringify(items.map(item => item.marketId));
    if (nextKey !== seriesKey) windowRange = undefined;
    seriesKey = nextKey;
    const available = deps.catalog().filter(entry => !items.some(item => item.marketId === entry.marketId));
    add.disabled = items.length >= maxComparisons || !available.length;
    add.replaceChildren(new Option(add.disabled ? '对比已满' : '＋ 添加品种', ''),
      ...available.map(item => new Option(item.market.symbol + ' · ' + marketLabel(item), item.marketId)));
    const histories = items.map(item => deps.history.get(item.marketId));
    const end = windowRange?.end ?? Math.max(0, ...histories.map(data => data ? Math.max(...data.keys()) : 0));
    const days = windowRange ? (end - windowRange.start) / day : periodDays(end, period.values[0] ?? '30');
    reset.el.hidden = !windowRange;
    const lines = histories.map(data => dailySeries(data ?? new Map(), end, days));
    const leaders = ranks(lines);
    retry.el.hidden = !histories.includes(null);
    summary.replaceChildren();
    for (const text of ['对比品种', '区间涨跌', '最大回撤', '相关系数', '排名 / 领跑天数', '']) summary.append(node('span', 'mh-note', text));
    items.forEach((entry, i) => {
      const result = lines[i]!;
      const item = node('button', 'mh-legend', entry.market.symbol + ' · ' + marketLabel(entry));
      item.dataset.id = entry.marketId;
      item.style.setProperty('--series', 'var(--series-' + i + ')');
      item.title = '在主图查看 ' + entry.marketId;
      item.onclick = () => deps.select(entry);
      const change = node('strong'), loss = node('span');
      tint(change, result.gain);
      tint(loss, result.drawdown);
      if (!histories[i]) change.textContent = histories[i] === null ? '不可用' : '加载中';
      else if (result.gain == null) change.textContent = '日线不足';
      const { n, value } = correlation(lines[0]!.returns, result.returns);
      const relationship = node('span', '', i === 0 ? '基准' : value?.toFixed(3) ?? '—');
      relationship.title = '与首行配对的日收益样本 ' + n + ' 个';
      const remove = node('button', 'mh-remove', '×');
      remove.dataset.id = entry.marketId;
      remove.title = '移除 ' + entry.marketId;
      remove.setAttribute('aria-label', remove.title);
      remove.onclick = () => deps.toggle(entry.marketId);
      const { rank, leads, samples } = leaders[i]!;
      const score = node('span', '', (rank ?? '—') + ' / ' + (samples ? leads : '—'));
      score.title = '共同样本 ' + samples + ' 天 · 仅统计独占第一的天数';
      summary.append(item, change, loss, relationship, score, remove);
    });
    const draw = lines.some(line => line.gains.some((g, i) => i > 0 && g != null && line.gains[i - 1] != null));
    destroyTable?.();
    destroyTable = undefined;
    const tableMode = display.values[0] === 'history';
    if (draw && tableMode) {
      const grid = createDataTable<number>({
        rowKey: i => String(i),
        columns: [
          { id: 'date', header: '日期 · UTC', cell: i => date(lines[0]!.start + day * i), sort: i => i },
          ...items.map((item, n) => ({
            id: item.marketId, header: item.market.symbol + ' · ' + marketLabel(item), align: 'end' as const,
            sort: (i: number) => lines[n]!.gains[i] ?? -Infinity,
            cell(i: number) { const value = node('span'); tint(value, lines[n]!.gains[i]); return value; },
          })),
        ],
        className: 'mh-returns',
      });
      grid.setRows(Array.from({ length: days + 1 }, (_, i) => days - i));
      graph.replaceChildren(grid.el);
      destroyTable = () => grid.destroy();
    } else graph.replaceChildren(draw ? plot(lines, (start, end) => {
      windowRange = { start, end };
      render();
    }) : node('div', 'mh-empty', !items.length ? '添加品种开始对比' :
      histories.includes(undefined) ? '正在加载日线…' : '日线不足，请缩短区间或更换品种'));
    note.textContent = (end ? date(end - days * day) + ' 至 ' + date(end) + ' · ' : '') +
      '按 UTC 已收盘日线计算，缺失日期留空。相关系数使用与首行重合的日收益，至少需要 3 组。' +
      (tableMode ? '各日数值为相对区间起点的累计涨跌幅。' : '拖选重新计算区间表现，双击还原。');
    if (restore || (focus === add && add.disabled)) {
      const target = restore instanceof HTMLInputElement ? graph.querySelector('input') :
        [...summary.querySelectorAll('button')].find(btn =>
          btn.className === restore?.className && btn.dataset.id === restore?.dataset.id);
      const fallback = add.disabled ? summary.querySelector('button') : add;
      (target ?? fallback)?.focus({ preventScroll: true });
    }
  }
  return { el, render, clear, destroy() { destroyTable?.(); display.destroy(); period.destroy(); reset.destroy(); retry.destroy(); } };
}
