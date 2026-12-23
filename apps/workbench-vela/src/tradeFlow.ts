import { createToggleGroup } from '@luxalgo/vela-ui/toggle-group';
import { RecentTradesSchema, type RecentTrades } from '@tragent-janus/protocol';
import { amount, liveSamplePanel, node, type LivePanelDeps } from './orderBookFrame';
import { compact, tradeFootprint } from './tradeFlowData';
import './tradeFlow.css';

const stamp = (ms: number) => new Date(ms).toISOString().slice(5, 19).replace('T', ' ');
const signed = (n: number) => (n > 0 ? '+' : '') + amount.format(n);
const tone = (n: number) => n === 0 ? '' : n > 0 ? 'tf-buy' : 'tf-sell';

export function createTradeFlow(deps: LivePanelDeps) {
  let sample: RecentTrades | null = null;
  let limit = 50;
  let footprint = false;
  const { root, content, refresh, onShow, onHide, destroy } = liveSamplePanel(
    deps, 'get_recent_trades', RecentTradesSchema.parse, value => { sample = value; paint(); });
  root.classList.add('janus-flow');
  const tools = node('div', 'book-tools');
  const view = createToggleGroup({
    label: '成交视图', size: 'sm',
    items: [{ label: '逐笔', value: 'tape' }, { label: '足迹', value: 'footprint' }],
    onValueChange: value => { footprint = value === 'footprint'; paint(); list.scrollTop = 0; },
  });
  const size = createToggleGroup({
    label: '成交样本', size: 'sm', defaultValue: String(limit),
    items: [25, 50, 100].map(n => ({ label: n + '笔', value: String(n) })),
    onValueChange: value => { limit = Number(value); paint(); list.scrollTop = 0; },
  });
  tools.append(view.el, size.el);
  const range = node('div', 'tf-range');
  const summary = node('div', 'tf-summary');
  const head = node('div', 'tf-row tf-head');
  const list = node('div', 'book-levels');
  list.tabIndex = 0;
  const note = node('div', 'book-note');
  content.append(tools, range, summary, head, list, note);

  function paint() {
    const data = sample && tradeFootprint(sample.trades, limit);
    if (!data || !sample) {
      range.textContent = sample ? '当前品种暂无公开成交' : '';
      summary.replaceChildren();
      head.replaceChildren();
      list.replaceChildren();
      note.textContent = '';
      return;
    }
    const { trades, rows, poc, peak, buy, sell, delta } = data;
    const start = stamp(trades.at(-1)!.timeMs);
    const end = stamp(trades[0]!.timeMs);
    const unit = sample.market.venue === 'okx' && sample.market.marketType === 'perp' ? '张' : '基础币';
    range.textContent = trades.length + ' 笔 · ' + start + ' – ' +
      (start.slice(0, 5) === end.slice(0, 5) ? end.slice(6) : end) + ' UTC';
    summary.replaceChildren(...[amount.format(buy), amount.format(sell), signed(delta), poc].map((value, i) => {
      const item = node('div');
      item.append(node('span', '', ['主动买', '主动卖', 'Delta', 'POC'][i]),
        node('strong', ['tf-buy', 'tf-sell', tone(delta), 'tf-poc-price'][i], value));
      item.title = value;
      return item;
    }));
    const columns = footprint ? ['主动卖', '价位', '主动买', 'Delta'] : ['时间', '成交价', '方向', '数量'];
    head.replaceChildren(...columns.map(text => node('span', '', text)));
    const fragment = document.createDocumentFragment();
    if (footprint) {
      for (const level of rows) {
        const row = node('div', 'tf-row tf-foot');
        row.classList.toggle('tf-poc', level.price === poc);
        row.style.setProperty('--sell', level.sell / peak * 100 + '%');
        row.style.setProperty('--buy', level.buy / peak * 100 + '%');
        row.append(node('span', 'tf-sell', amount.format(level.sell)), node('strong', '', level.price),
          node('span', 'tf-buy', amount.format(level.buy)), node('span', tone(level.delta), signed(level.delta)));
        fragment.append(row);
      }
    } else {
      for (const t of trades) {
        const row = node('div', 'tf-row');
        row.title = new Date(t.timeMs).toISOString() + ' · #' + t.id + ' · ' + t.price + ' × ' + t.size;
        row.append(node('span', '', stamp(t.timeMs).slice(6)), node('strong', 'tf-' + t.side, compact(t.price)),
          node('span', 'tf-' + t.side, t.side === 'buy' ? '买' : '卖'), node('span', '', compact(t.size)));
        fragment.append(row);
      }
    }
    list.replaceChildren(fragment);
    note.textContent = '最近成交样本 · 数量单位为' + unit + ' · 约每 3 秒更新\n' +
      'Delta 为主动买量减主动卖量，POC 为样本成交量最大价位。';
  }
  return {
    root, refresh, onShow, onHide,
    destroy() { destroy(); view.destroy(); size.destroy(); },
  };
}
