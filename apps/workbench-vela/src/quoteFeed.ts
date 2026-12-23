import { formatMarketId, type MarketQuote, type MarketRef, type SymbolCatalogEntry } from '@tragent-janus/protocol';
import type { BridgeClient } from './bridgeClient';

type Sources = {
  bridge: Pick<BridgeClient, 'subscribeQuotes'>;
  live(): boolean;
  onQuote(before: MarketQuote | undefined, after: MarketQuote): void;
  publish(): void;
  onExpiry(): void;
};

/** Active alerts outlive the recently opened list. Never monitor a different listing of the same asset. */
export function quoteUniverse(catalog: readonly SymbolCatalogEntry[], alerts: readonly MarketRef[]) {
  const unique = new Map(catalog.map(entry => [entry.marketId, entry.market]));
  for (const market of alerts) unique.set(formatMarketId(market), market);
  return unique;
}

// The default per-venue bucket admits 11 background calls in a burst and refills
// 10 in 1.25 s. Spread the 5 s polls across at most four phases. For a crowded
// venue the server rotates deferred requests. Put alerts first, keeping their
// batches small enough for two rounds even with all 50 rules on one venue.
export function quoteBatches(catalog: readonly SymbolCatalogEntry[], alerts: readonly MarketRef[]) {
  const universe = quoteUniverse(catalog, alerts);
  const priority = new Set(alerts.map(formatMarketId));
  const batches: MarketRef[][] = [];
  for (const venue of ['binance', 'okx'] as const) {
    const group = [...universe.values()].filter(market => market.venue === venue);
    if (group.length > 40) group.sort((a, b) =>
      Number(priority.has(formatMarketId(b))) - Number(priority.has(formatMarketId(a))));
    const size = Math.min(17, Math.max(10, Math.ceil(group.length / 4)));
    group.forEach((market, i) => {
      const phase = Math.min(3, Math.floor(i / size));
      (batches[phase] ??= []).push(market);
    });
  }
  return batches;
}

export function createQuoteFeed({ bridge, live, publish, onQuote, onExpiry }: Sources) {
  const quotes = new Map<string, MarketQuote>();
  const received = new Map<string, number>();
  let version = 0;
  let subscription = '';
  let stops: (() => void)[] = [];
  let expiry: ReturnType<typeof setInterval> | undefined;

  function stop() {
    version++;
    subscription = '';
    clearInterval(expiry);
    for (const dispose of stops) dispose();
    stops = [];
  }

  function clear() {
    stop();
    received.clear();
    quotes.clear();
    publish();
  }

  function sync(catalog: readonly SymbolCatalogEntry[], alerts: readonly MarketRef[]) {
    if (!live()) return clear();
    const batches = quoteBatches(catalog, alerts);
    const key = JSON.stringify(batches.map(batch => batch.map(formatMarketId).sort()));
    if (key === subscription) return;
    stop();
    subscription = key;
    const token = version;
    const current = new Set(batches.flat().map(formatMarketId));
    for (const id of quotes.keys()) {
      if (!current.has(id)) {
        quotes.delete(id);
        received.delete(id);
      }
    }
    publish();
    function subscribe(markets: MarketRef[]) {
      if (token !== version || !live()) return;
      stops.push(bridge.subscribeQuotes({ markets }, batch => {
        if (token !== version || !live()) return;
        for (const quote of batch) {
          const before = quotes.get(quote.marketId);
          if (before && before.timeMs >= quote.timeMs) continue;
          received.set(quote.marketId, Date.now());
          quotes.set(quote.marketId, quote);
          onQuote(before, quote);
        }
        publish();
      }));
    }

    batches.forEach((markets, i) => {
      if (i === 0) return subscribe(markets);
      const timer = setTimeout(() => subscribe(markets), i * 5_000 / batches.length);
      stops.push(() => clearTimeout(timer));
    });

    // Age by receipt time so a silent exchange cannot display the previous session forever.
    expiry = setInterval(() => {
      if (token !== version || !live()) return;
      let changed = false;
      for (const [id, at] of received) {
        if (Date.now() - at < 60_000) continue;
        received.delete(id);
        quotes.delete(id);
        changed = true;
      }
      if (changed) { publish(); onExpiry(); }
    }, 5_000);
  }

  return { quotes, clear, sync, stop };
}
