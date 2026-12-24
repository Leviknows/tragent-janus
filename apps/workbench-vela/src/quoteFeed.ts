import { formatMarketId, type MarketQuote, type MarketRef, type SymbolCatalogEntry } from '@tragent-janus/protocol';
import type { BridgeClient } from './bridgeClient';
import { watchEntries } from './hubFeed';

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
  let startedAt = 0;
  let watchKey = '';
  let stopWatch: (() => void) | undefined;
  let subscription = '';
  let stops: (() => void)[] = [];
  let expiry: ReturnType<typeof setInterval> | undefined;

  function stop() {
    version++;
    stopWatch?.();
    stopWatch = undefined;
    watchKey = '';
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

  function subscribe(markets: MarketRef[]) {
    let active = true;
    const cancel = bridge.subscribeQuotes({ markets }, batch => {
      if (!active || !live()) return;
      for (const quote of batch) {
        const before = quotes.get(quote.marketId);
        if (before && before.timeMs >= quote.timeMs) continue;
        received.set(quote.marketId, Date.now());
        quotes.set(quote.marketId, quote);
        onQuote(before, quote);
      }
      publish();
    });
    return () => { active = false; cancel(); };
  }

  // Keep alerts and the catalog running when a star changes. Start a single
  // supplemental stream between regular batches, never one stream per row.
  function watch(markets: MarketRef[], phases: number) {
    const gap = 5_000 / Math.max(2, phases);
    // A typical two-phase catalog leaves 10 background requests per venue
    // between polls. Reduce the page size when alerts need more phases.
    const size = phases >= 4 ? 2 : phases === 3 ? 3 : 10;
    const groups = ['binance', 'okx'].map(venue => markets.filter(m => m.venue === venue).reverse());
    const rotate = groups.some(group => group.length > size);
    let page = 0;
    let cancel: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      const elapsed = Date.now() - startedAt;
      const delay = gap / 2 - elapsed % gap;
      timer = setTimeout(() => {
        if (!live()) return;
        const batch = groups.flatMap(group => {
          if (!group.length) return [];
          const start = page % Math.ceil(group.length / size) * size;
          return group.slice(start, start + size);
        });
        cancel = subscribe(batch);
        page++;
        // A short watchlist keeps its normal subscription. For overflow,
        // cancel before the bridge's next poll and give the next page a turn.
        if (rotate) timer = setTimeout(() => { cancel?.(); cancel = undefined; schedule(); }, 4_500);
      }, delay < 100 ? delay + gap : delay);
    }
    schedule();
    return () => { clearTimeout(timer); cancel?.(); };
  }

  function startCatalog(batches: MarketRef[][]) {
    startedAt = Date.now();
    const token = version;
    batches.forEach((markets, i) => {
      if (i === 0) return stops.push(subscribe(markets));
      const timer = setTimeout(() => {
        if (token === version && live()) stops.push(subscribe(markets));
      }, i * 5_000 / batches.length);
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

  function sync(catalog: readonly SymbolCatalogEntry[], alerts: readonly MarketRef[], favorites: ReadonlySet<string> = new Set()) {
    if (!live()) return clear();
    const batches = quoteBatches(catalog, alerts);
    const key = JSON.stringify(batches.map(batch => batch.map(formatMarketId).sort()));
    const current = new Set(batches.flat().map(formatMarketId));
    const extra = watchEntries([], favorites).filter(entry => !current.has(entry.marketId));
    const nextWatch = extra.map(entry => entry.marketId).sort().join(',');
    if (key === subscription && watchKey === nextWatch) return;
    if (key !== subscription) {
      stop();
      subscription = key;
      startCatalog(batches);
    }
    stopWatch?.();
    watchKey = nextWatch;
    stopWatch = extra.length ? watch(extra.map(entry => entry.market), batches.length) : undefined;
    for (const entry of extra) current.add(entry.marketId);
    for (const id of quotes.keys()) {
      if (!current.has(id)) {
        quotes.delete(id);
        received.delete(id);
      }
    }
    publish();
  }

  return { quotes, clear, sync, stop };
}
