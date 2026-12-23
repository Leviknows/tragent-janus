import {
  formatMarketId, JanusServiceError, type MarketRef, type OrderBook, type RecentTrades,
} from '@tragent-janus/protocol';

export function depthLadder(book: OrderBook, count: number) {
  function accumulate(levels: OrderBook['bids']) {
    let sum = 0;
    return levels.slice(0, count).map(([price, size]) => ({ price, size, total: sum += Number(size) }));
  }
  const bids = accumulate(book.bids);
  const asks = accumulate(book.asks);
  const bid = Number(bids[0]!.price);
  const ask = Number(asks[0]!.price);
  const digits = (price: string) => price.split('.')[1]?.length ?? 0;
  const precision = Math.max(digits(bids[0]!.price), digits(asks[0]!.price));
  const buy = bids.at(-1)!.total;
  const sell = asks.at(-1)!.total;
  return {
    bids, asks: asks.reverse(),
    mid: (bid + ask) / 2, spread: Number((ask - bid).toFixed(precision)), max: Math.max(buy, sell),
    buyPercent: 100 * buy / (buy + sell),
  };
}

export type SampleState = 'loading' | 'stale' | 'unavailable' | 'limited' | 'retrying';

// The UI invalidates an in-flight read on every hide, replay transition or market change.
// Never retain the last snapshot indefinitely while the next request is stalled.
export function createSamplePoller<T extends OrderBook | RecentTrades>(
  activeMarket: () => MarketRef | null,
  read: (market: MarketRef) => Promise<unknown>,
  parse: (value: unknown) => T,
  render: (value: T | SampleState | null) => void,
) {
  let generation = 0;
  let currentId: string | undefined;
  let next: ReturnType<typeof setTimeout> | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  function refresh() {
    const market = activeMarket();
    const id = market ? formatMarketId(market) : undefined;
    if (id && id === currentId) return;
    const version = ++generation;
    currentId = id;
    clearTimeout(next);
    clearTimeout(expiry);
    render(market ? 'loading' : null);
    if (!market) return;

    function current() {
      if (version !== generation) return false;
      const active = activeMarket();
      if (active && formatMarketId(active) === id) return true;
      refresh();
      return false;
    }

    let lastEvent = 0;
    async function poll(source: MarketRef) {
      if (!current()) return;
      let delay = 1_500;
      try {
        const raw = await read(source);
        if (!current()) return;
        const sample = parse(raw);
        if (formatMarketId(sample.market) !== id) throw new Error('Mismatched market');
        const now = Date.now();
        // A quiet market can have an old last trade in a freshly fetched sample.
        const trades = 'trades' in sample;
        const event = trades ? sample.trades[0]?.timeMs ?? 0 : sample.eventMs ?? sample.receivedAtMs;
        if (trades) delay = 3_000;
        const ttl = Math.min(sample.receivedAtMs + 6_000, trades ? Infinity : event + 10_000) - now;
        clearTimeout(expiry);
        if (ttl <= 0 || event < lastEvent || event > now + 5_000 || sample.receivedAtMs > now + 5_000) {
          render('stale');
        } else {
          lastEvent = event;
          render(sample);
          expiry = setTimeout(() => { if (current()) render('stale'); }, ttl);
        }
      } catch (error) {
        if (!current()) return;
        clearTimeout(expiry);
        const code = error instanceof JanusServiceError ? error.code : null;
        if (code === 'NOT_IMPLEMENTED_YET' || code === 'INVALID_PARAMS') {
          render('unavailable');
          return;
        }
        render(code === 'RATE_LIMITED' ? 'limited' : 'retrying');
        delay = 5_000;
      }
      if (current()) next = setTimeout(() => poll(source), delay);
    }
    void poll(market);
  }
  return refresh;
}
