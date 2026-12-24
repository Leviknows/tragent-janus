import type { Bar } from '@tragent-janus/protocol';
import { node, percent, tint } from './marketHubCompare';
import { instrumentDetails } from './marketHubModel';

const format = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 9 });
const value = (n: number | null | undefined) => n == null ? '—' : format.format(n);

export function createDetails(refresh: () => void) {
  const el = node('details', 'mh-instrument');
  const details = node('div');
  el.append(node('summary', '', '52 周区间与均线趋势'), details);
  el.ontoggle = () => { if (el.isConnected) refresh(); };
  function render(bars: readonly Bar[] | null | undefined) {
    const end = bars?.at(-1)?.openMs;
    details.replaceChildren();
    if (!el.open) return;
    if (end == null || !bars) {
      details.textContent = bars === undefined ? '正在载入日线…' : '日线暂不可用';
      return;
    }
    const stats = instrumentDetails(bars, end);
    details.append(node('p', 'mh-note', '截至 ' + new Date(end).toISOString().slice(0, 10) + ' 收盘 · UTC'));
    const heading = node('div', 'mh-facts');
    heading.append(node('span', 'mh-note', '收盘价'), node('span', '', value(stats.last?.close)),
      node('span', 'mh-note', '52 周低 / 高'), node('span', '', value(stats.low) + ' / ' + value(stats.high)));
    details.append(heading);
    if (stats.position != null) {
      const gauge = node('meter');
      gauge.max = 100;
      gauge.value = stats.position;
      gauge.setAttribute('aria-label', '收盘价在 52 周区间的位置');
      details.append(gauge, node('span', 'mh-note', '区间位置 ' + percent(stats.position)));
    }
    function table(headers: string[]) {
      const root = node('table');
      const head = node('tr');
      head.append(...headers.map(text => node('th', '', text)));
      root.append(head);
      details.append(root);
      return root;
    }
    const periods = table(['时段', '开收涨跌', '高低价差']);
    for (const { name, change, range } of stats.periods) {
      const tr = node('tr'), move = node('td');
      tint(move, change);
      tr.append(node('td', '', name), move, node('td', '', value(range)));
      periods.append(tr);
    }
    const averages = table(['均线', '均价', '趋势', '收盘偏离']);
    for (const { length, sma, slope, distance } of stats.averages) {
      const tr = node('tr'), delta = node('td');
      tint(delta, distance);
      tr.append(node('td', '', 'SMA ' + length), node('td', '', value(sma)),
        node('td', '', slope == null ? '—' : slope > 0 ? '↗' : slope < 0 ? '↘' : '→'), delta);
      averages.append(tr);
    }
  }
  return { el, render };
}
