import { createToggleGroup } from '@luxalgo/vela-ui/toggle-group';
import { OrderBookSchema, type OrderBook } from '@tragent-janus/protocol';
import { depthLadder } from './orderBookData';
import { amount, liveSamplePanel, node, type LivePanelDeps } from './orderBookFrame';
import { compact } from './tradeFlowData';

const midPrice = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 12 });

export function createOrderBook(deps: LivePanelDeps) {
  let snapshot: OrderBook | null = null;
  let depth = 10;
  let ladder = false;
  const { content, activeMarket, destroy, ...panel } = liveSamplePanel(deps, 'get_order_book', OrderBookSchema.parse, value => {
    const previous = snapshot;
    snapshot = value;
    if (snapshot) return paint(!previous);
    asks.replaceChildren();
    bids.replaceChildren();
    buy.textContent = sell.textContent = mid.textContent = gap.textContent = '';
    fill.style.width = '0';
  });
  const controls = node('div', 'book-tools');
  const view = createToggleGroup({
    label: '盘口视图', size: 'sm',
    items: [{ label: '盘口', value: 'book' }, { label: '梯形', value: 'ladder' }],
    onValueChange: value => { ladder = value === 'ladder'; paint(); },
  });
  const size = createToggleGroup({
    label: '每侧档位', size: 'sm', defaultValue: String(depth),
    items: [5, 10, 20].map(n => ({ label: n + '档', value: String(n) })),
    onValueChange: value => { depth = Number(value); paint(true); },
  });
  controls.append(view.el, size.el);
  const split = node('div', 'book-header');
  const buy = node('strong', 'book-buy');
  const sell = node('strong', 'book-sell');
  split.append(buy, sell);
  const meter = node('div', 'book-meter');
  meter.title = '所选档位内买卖挂单量占比';
  const fill = node('div');
  meter.append(fill);
  const headings = node('div', 'book-cols');
  const levels = node('div', 'book-levels');
  const asks = node('div', 'book-sell');
  const bids = node('div', 'book-buy');
  const center = node('div', 'book-center');
  const mid = node('strong');
  const gap = node('span');
  center.append(mid, gap);
  levels.append(asks, center, bids);
  const note = node('div', 'book-note');
  content.append(controls, split, meter, headings, levels, note);

  async function copyPrice(price: string) {
    try {
      await navigator.clipboard.writeText(price);
      deps.notify('价位已复制');
    } catch {
      deps.notify('复制失败，请检查剪贴板权限');
    }
  }

  // Reuse rows by level to keep keyboard focus and hover stable across snapshots.
  function updateSide(host: HTMLElement, rows: ReturnType<typeof depthLadder>['bids'], max: number) {
    const bid = host === bids;
    while (host.childElementCount > rows.length) host.lastElementChild!.remove();
    rows.forEach(({ price, size, total }, i) => {
      let row = host.children[i] as HTMLButtonElement | undefined;
      if (!row) {
        row = document.createElement('button');
        row.type = 'button';
        row.className = 'book-cols';
        row.append(node('span'), node('span'), node('span'));
        row.onclick = () => {
          if (activeMarket() && row?.dataset.price) void copyPrice(row.dataset.price);
        };
        host.append(row);
      }
      row.dataset.price = price;
      row.title = '复制价位 ' + price;
      row.setAttribute('aria-label', (bid ? '买' : '卖') + '价 ' + price + '，数量 ' + size + '，点击复制价格');
      row.style.setProperty('--depth', total / max * 100 + '%');
      const values = ladder
        ? [bid ? compact(size) : '', compact(price), bid ? '' : compact(size)]
        : [compact(price), compact(size), amount.format(total)];
      values.forEach((value, index) => {
        const cell = row.children[index]!;
        if (cell.textContent !== value) cell.textContent = value;
      });
    });
  }

  function paint(recenter = false) {
    if (!snapshot) return;
    const data = depthLadder(snapshot, depth);
    const { market } = snapshot;
    const unit = market.venue === 'okx' && market.marketType === 'perp' ? '张' : '基础币';
    const ratio = Math.round(data.buyPercent * 10);
    buy.textContent = '买 ' + (ratio / 10).toFixed(1) + '%';
    sell.textContent = ((1_000 - ratio) / 10).toFixed(1) + '% 卖';
    fill.style.width = data.buyPercent + '%';
    content.dataset.view = ladder ? 'ladder' : 'book';
    headings.replaceChildren(...(ladder ? ['买量', '价位', '卖量'] : ['价位', '数量', '累计'])
      .map(label => node('span', '', label)));
    note.textContent = '公开快照 · 数量单位为' + unit + ' · 点击复制价位';
    mid.textContent = '中间价 ' + midPrice.format(data.mid);
    gap.textContent = '价差 ' + amount.format(data.spread);
    updateSide(asks, data.asks, data.max);
    updateSide(bids, data.bids, data.max);
    if (recenter) levels.scrollTop = center.offsetTop + (center.offsetHeight - levels.clientHeight) / 2;
  }

  return {
    ...panel,
    destroy() {
      destroy();
      view.destroy();
      size.destroy();
    },
  };
}
