import { formatMarketId, type MarketRef, type OrderBook, type RecentTrades } from '@tragent-janus/protocol';
import type { BridgeClient } from './bridgeClient';
import { createSamplePoller, type SampleState } from './orderBookData';
import './orderBook.css';

type Mode = 'live' | 'offline' | 'replay' | 'disconnected';
export interface LivePanelDeps {
  bridge: BridgeClient;
  getMarket(): MarketRef;
  getMode(): Mode;
  notify(message: string): void;
}

export function node(tag: 'div' | 'span' | 'strong', name = '', text = '') {
  const el = document.createElement(tag);
  el.className = name;
  el.textContent = text;
  return el;
}

export const amount = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 8 });
const clock = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium', hour12: false });

export function liveSamplePanel<T extends OrderBook | RecentTrades>(
  { bridge, getMarket, getMode }: LivePanelDeps,
  method: 'get_order_book' | 'get_recent_trades',
  parse: (raw: unknown) => T,
  render: (sample: T | null) => void,
) {
  const label = method === 'get_order_book' ? '盘口' : '逐笔成交';
  const messages: Record<SampleState | Exclude<Mode, 'live'>, string> = {
    offline: method === 'get_order_book'
      ? '连接本机桥后，可查看此品种的实时买卖挂单和累计深度。'
      : '连接本机桥后，可查看此品种的公开逐笔成交与分价足迹。',
    replay: '回放期间暂停' + label + '，退出回放后恢复。',
    disconnected: '本机桥已断开，重新连接后恢复' + label + '。',
    loading: '正在读取' + label + '…',
    unavailable: '当前本机桥或品种不支持' + label + '。',
    stale: '数据已过期，等待新快照…',
    limited: '请求受限，稍后自动重试。',
    retrying: '暂时无法读取' + label + '，正在重试…',
  };
  let shown = false;
  let destroyed = false;
  const root = node('div', 'janus-side-panel janus-book');
  const header = node('div', 'book-header');
  const symbol = node('strong');
  const time = node('span');
  header.append(symbol, time);
  const empty = node('div', 'book-empty');
  empty.role = 'status';
  const message = node('span');
  const connect = document.createElement('button');
  connect.type = 'button';
  connect.textContent = '连接本机桥';
  connect.popoverTargetElement = document.getElementById('bridge');
  empty.append(message, connect);

  const content = node('div', 'book-content');
  root.append(header, empty, content);
  function activeMarket() {
    return !destroyed && shown && !document.hidden && getMode() === 'live' && bridge.isConnected()
      ? getMarket() : null;
  }
  const refresh = createSamplePoller(activeMarket, market => bridge.rpc(method, { market }), parse, state => {
    const sample = state && typeof state === 'object' ? state : null;
    content.hidden = !sample;
    empty.hidden = !!sample;
    time.textContent = sample ? clock.format(sample.receivedAtMs) : '';
    time.title = '本机接收时间';
    render(sample);
    if (sample || !shown || destroyed) return;
    symbol.textContent = formatMarketId(getMarket());
    const mode = getMode();
    const status = typeof state === 'string' ? state : mode === 'live' ? 'disconnected' : mode;
    message.textContent = messages[status];
    connect.hidden = !connect.popoverTargetElement || (status !== 'offline' && status !== 'disconnected');
  });
  document.addEventListener('visibilitychange', refresh);
  return {
    root, content, activeMarket, refresh,
    onShow() { shown = true; refresh(); },
    onHide() { shown = false; refresh(); },
    destroy() {
      destroyed = true;
      document.removeEventListener('visibilitychange', refresh);
      refresh();
    },
  };
}
