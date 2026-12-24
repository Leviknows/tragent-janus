import { formatMarketId, MarketQuoteSchema, OrderBookSchema, type MarketQuote, type DrawingIR } from '@tragent-janus/protocol';
import type { BridgeClient } from './bridgeClient';
import type { PriceAlert } from './localTools';

export const sources = { last: '最新价', mid: '买卖中间价', mark: '标记价' };

export function projectLine(drawing: DrawingIR, time: number) {
  const [a, b] = drawing.anchors;
  if (!a || !drawing.visible || (drawing.paneId && drawing.paneId !== 'price')) return;
  const flat = ['horizontal_line', 'horizontal_ray'].includes(drawing.kind);
  if (!flat && !['trend_line', 'extended_line', 'ray'].includes(drawing.kind)) return;
  if (!flat && (!b || a.timeMs === b.timeMs)) return;
  const slope = !flat && b ? (b.price - a.price) / (b.timeMs - a.timeMs) : 0;
  const target = a.price + slope * (time - a.timeMs);
  if (Number.isFinite(target) && target > 0) return { target, line: { time, slope } };
}

// Share a single read across all matching rules. No extra traffic without active
// non-last rules. Each source has its own crossing baseline and lifecycle.
export function createAlertSources(
  bridge: Pick<BridgeClient, 'rpc'>,
  publish: (source: PriceAlert['source'], before: MarketQuote | undefined, after: MarketQuote) => void,
) {
  const samples = new Map<string, MarketQuote>();
  const pending = new Map<string, symbol>();

  async function request(source: 'mid' | 'mark', { market, marketId }: MarketQuote) {
    const key = source + marketId;
    if (pending.has(key)) return;
    const token = Symbol();
    pending.set(key, token);
    try {
      let quote: MarketQuote;
      if (source === 'mark') {
        quote = MarketQuoteSchema.parse(await bridge.rpc('get_mark_price', { market }));
      } else {
        const book = OrderBookSchema.parse(await bridge.rpc('get_order_book', { market }));
        const last = (Number(book.bids[0]![0]) + Number(book.asks[0]![0])) / 2;
        quote = { market: book.market, marketId, last, timeMs: book.eventMs ?? book.receivedAtMs };
      }
      if (pending.get(key) !== token || quote.marketId !== marketId || formatMarketId(quote.market) !== marketId) return;
      const before = samples.get(key);
      if (before && before.timeMs >= quote.timeMs) return;
      samples.set(key, quote);
      publish(source, before, quote);
    } catch {
      if (pending.get(key) === token) samples.delete(key);
    } finally {
      if (pending.get(key) === token) pending.delete(key);
    }
  }

  return {
    request,
    reset() { pending.clear(); samples.clear(); },
    ready(source: PriceAlert['source'], id: string) {
      return (samples.get(source + id)?.timeMs ?? 0) >= Date.now() - 15000;
    },
  };
}
