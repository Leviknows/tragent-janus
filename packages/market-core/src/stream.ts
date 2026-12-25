import WebSocket from 'ws';
import {
  JanusServiceError,
  type Bar,
  type BarSnapshot,
  type LiveStreamEvent,
  type LiveStreamState,
  type MarketCoreService,
  type MarketQuote,
  type MarketRef,
  type SubscribeBarsRequest,
  type Timeframe,
} from '@tragent-janus/protocol';
import {
  okxInterval,
  normalizeBinanceSymbol,
  normalizeOkxSymbol,
  parseCandle,
  parseOkxCandles,
} from './exchanges.js';
import { aggregateBars, aggregation } from './intervals.js';
import { prepareCanonicalIndicators } from './indicators.js';
import { buildBarSnapshot, type SnapshotCache } from './snapshot.js';

type SocketEvent = 'open' | 'message' | 'error' | 'close';

export interface MinimalWebSocket {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  terminate?(): void;
  on?(event: SocketEvent, listener: (data: unknown) => void): void;
  addEventListener?(event: SocketEvent, listener: (event: unknown) => void): void;
}

export interface StreamOptions {
  createWebSocket?: (url: string) => MinimalWebSocket;
  quotePollMs?: number;
  heartbeatMs?: number;
}

interface StreamContext extends StreamOptions {
  now: () => number;
  cache: SnapshotCache;
  getBars: MarketCoreService['getBars'];
  fetchQuote: (market: MarketRef, signal: AbortSignal) => Promise<MarketQuote>;
}

interface Subscriber {
  market: MarketRef;
  limit: number;
  compute?: ReturnType<typeof prepareCanonicalIndicators>;
  emit: (event: LiveStreamEvent) => void;
}

function socketUrl(market: MarketRef, symbol: string, timeframe: Timeframe): string {
  if (market.venue === 'okx') return 'wss://ws.okx.com:8443/ws/v5/business';
  const host = market.marketType === 'spot' ? 'stream.binance.com:9443' : 'fstream.binance.com';
  return `wss://${host}/ws/${encodeURIComponent(symbol.toLowerCase())}@kline_${timeframe}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function parseMessage(
  event: unknown, venue: MarketRef['venue'], symbol: string, timeframe: Timeframe, nowMs: number,
): Bar[] {
  const data = isObject(event) && 'data' in event ? event.data : event;
  const text = String(data);
  if (text === 'pong') return [];
  const message: unknown = JSON.parse(text);
  if (!isObject(message)) return [];
  if (venue === 'binance') {
    const k = message.k;
    if (message.e !== 'kline' || !isObject(k) || typeof k.x !== 'boolean') return [];
    if ((message.s != null && message.s !== symbol) || (k.s != null && k.s !== symbol)) return [];
    if (k.i != null && k.i !== timeframe) return [];
    return [parseCandle([k.t, k.o, k.h, k.l, k.c, k.v], timeframe, nowMs, k.x)];
  }
  if (message.event === 'error') throw new Error('OKX subscription failed');
  if (!Array.isArray(message.data)) return [];
  const arg = message.arg;
  if (isObject(arg) && (
    (arg.instId != null && arg.instId !== symbol) ||
    (arg.channel != null && arg.channel !== 'candle' + okxInterval(timeframe))
  )) return [];
  return parseOkxCandles(message.data, timeframe, nowMs);
}

function createBarStream(
  market: MarketRef, symbol: string, timeframe: Timeframe,
  { now, cache, getBars, createWebSocket = (url) => new WebSocket(url), heartbeatMs = 20_000 }: StreamContext,
) {
  const subscribers = new Set<Subscriber>();
  const group = aggregation(market.venue, timeframe);
  const source = group?.source ?? timeframe;
  const url = socketUrl(market, symbol, source);
  let parts: Bar[] = [];
  let state: LiveStreamState = 'connecting';
  let bars: Bar[] = [];
  let maxLimit = 0;
  let seeding = false;
  let socket: MinimalWebSocket | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;

  function status(next: LiveStreamState, message?: string) {
    state = next;
    for (const sub of subscribers) {
      sub.emit({ type: 'stream_status', market: sub.market, timeframe, state, message });
    }
  }

  function publish(bar: Bar, nowMs: number) {
    const last = bars.at(-1);
    if (last && bar.openMs < last.openMs) return;
    if (last?.openMs === bar.openMs) bars[bars.length - 1] = bar;
    else bars.push(bar);
    if (bars.length > maxLimit) bars.shift();

    // Aliases share the socket, but the caller's exact symbol is part of the REST snapshot hash.
    const snapshots = new Map<string, BarSnapshot>();
    for (const sub of subscribers) {
      const key = `${sub.market.symbol}:${sub.limit}`;
      let snapshot = snapshots.get(key);
      if (!snapshot) {
        snapshot = buildBarSnapshot({
          market: sub.market, timeframe, limit: sub.limit, asOfMs: null, includeUnclosed: true,
        }, bars, nowMs);
        snapshots.set(key, snapshot);
        cache.set(snapshot);
      }
      sub.emit({
        type: 'live_bar', market: snapshot.meta.market, timeframe,
        bar: snapshot.bars.at(-1)!, meta: snapshot.meta,
        ...(sub.compute && { indicators: sub.compute(snapshot) }),
      });
    }
  }

  function releaseSocket() {
    clearInterval(heartbeat);
    const previous = socket;
    socket = undefined;
    if (previous?.terminate) previous.terminate();
    else previous?.close();
  }

  function reconnect() {
    releaseSocket();
    if (!subscribers.size || retry) return;
    retry = setTimeout(() => {
      retry = undefined;
      if (group) void seed();
      else connect();
    }, Math.min(1_000 * 2 ** attempt++, 15_000));
    retry.unref();
    status('reconnecting');
  }

  function connect() {
    if (!subscribers.size || socket || retry) return;
    try {
      const ws: MinimalWebSocket = createWebSocket(url);
      socket = ws;
      const listen = ws.on?.bind(ws) ?? ws.addEventListener!.bind(ws);
      const failed = () => {
        if (socket !== ws) return;
        status('error', 'Exchange WebSocket error');
        reconnect();
      };
      listen('error', failed);
      listen('close', () => {
        if (socket !== ws) return;
        socket = undefined;
        reconnect();
      });
      listen('open', () => {
        if (socket !== ws) return;
        attempt = 0;
        if (market.venue === 'okx') {
          try {
            ws.send(JSON.stringify({
              op: 'subscribe', args: [{ channel: 'candle' + okxInterval(source), instId: symbol }],
            }));
          } catch {
            return failed();
          }
          heartbeat = setInterval(() => {
            if (socket !== ws || ws.readyState !== WebSocket.OPEN) return;
            try { ws.send('ping'); } catch { failed(); }
          }, heartbeatMs);
          heartbeat.unref();
        }
        status('connected');
      });
      listen('message', (event) => {
        if (socket !== ws) return;
        const nowMs = now();
        let updates: Bar[];
        try {
          updates = parseMessage(event, market.venue, symbol, source, nowMs);
        } catch {
          status('error', 'Invalid exchange candle message');
          return;
        }
        for (const bar of updates) {
          if (!group) { publish(bar, nowMs); continue; }
          // WebSocket candles carry cumulative volume. Replace a tick, never add it twice.
          // A close confirmation can arrive after the next sub-bar. Keep the
          // last two or three in time order and never regress a confirmed part.
          const index = parts.findIndex(part => part.openMs === bar.openMs);
          if (index >= 0) {
            if (parts[index]!.closed && !bar.closed) continue;
            parts[index] = bar;
          } else {
            parts.push(bar);
            parts = parts.sort((a, b) => a.openMs - b.openMs).slice(-group.count);
            if (parts[0]!.openMs > bar.openMs) continue;
          }
          const bucket = aggregateBars(parts, timeframe, nowMs).at(-1);
          if (bucket && bucket.closeMs >= parts.at(-1)!.closeMs) publish(bucket, nowMs);
        }
      });
    } catch {
      status('error', 'Unable to connect to exchange');
      reconnect();
    }
  }

  async function seed() {
    if (seeding) return;
    seeding = true;
    // Coalesce synchronous subscriptions into the largest requested REST window.
    await Promise.resolve();
    while (subscribers.size) {
      const limit = maxLimit;
      try {
        const snapshot = await getBars({ market, timeframe, limit, asOfMs: null, includeUnclosed: true });
        if (group && !socket && subscribers.size) {
          const recent = await getBars({ market, timeframe: source, limit: group.count, asOfMs: null, includeUnclosed: true });
          parts = [...recent.bars];
          // No socket can race this read. Replace stale pre-disconnect partials.
          bars = [];
        }
        if (!subscribers.size) break;
        // A larger subscriber can join mid-stream. Never overwrite a live update with its REST seed.
        const first = bars[0]?.openMs ?? Infinity;
        bars = [...snapshot.bars.filter((bar) => bar.openMs < first), ...bars].slice(-maxLimit);
      } catch {
        status('error', 'Unable to load initial candles');
      }
      if (maxLimit <= limit) break;
    }
    seeding = false;
    connect();
  }

  return {
    add(sub: Subscriber) {
      subscribers.add(sub);
      sub.emit({ type: 'stream_status', market: sub.market, timeframe, state });
      if (sub.limit > maxLimit) {
        maxLimit = sub.limit;
        void seed();
      }
    },
    remove(sub: Subscriber) {
      if (!subscribers.delete(sub)) return false;
      if (!subscribers.size) return true;
      maxLimit = Math.max(...Array.from(subscribers, (s) => s.limit));
      bars = bars.slice(-maxLimit);
      return false;
    },
    close() {
      subscribers.clear();
      bars = [];
      clearTimeout(retry);
      releaseSocket();
    },
  };
}

export function createMarketStreams(context: StreamContext) {
  const streams = new Map<string, ReturnType<typeof createBarStream>>();
  const polls = new Set<() => void>();

  function subscribeBars(req: SubscribeBarsRequest, emit: Subscriber['emit']) {
    const { market, timeframe, limit, indicators } = req;
    const { venue, marketType } = market;
    const symbol = venue === 'okx'
      ? normalizeOkxSymbol(market.symbol, marketType)
      : normalizeBinanceSymbol(market.symbol);
    const compute = indicators && prepareCanonicalIndicators(indicators);
    const sub = { market, limit, compute, emit };
    const key = `${venue}:${marketType}:${symbol}:${timeframe}`;
    let stream = streams.get(key);
    if (!stream) {
      stream = createBarStream(market, symbol, timeframe, context);
      streams.set(key, stream);
    }
    stream.add(sub);
    return () => {
      if (stream.remove(sub)) {
        streams.delete(key);
        stream.close();
      }
    };
  }

  function subscribeQuotes(markets: readonly MarketRef[], onQuotes: (quotes: MarketQuote[]) => void) {
    const controller = new AbortController();
    const { signal } = controller;
    let order = markets.map((_, i) => i);
    let busy = false;
    async function poll() {
      if (signal.aborted || busy) return;
      busy = true;
      const results = await Promise.allSettled(order.map((i) => context.fetchQuote(markets[i]!, signal)));
      busy = false;
      if (signal.aborted) return;

      // Give rate-limited symbols first use of the next refill, preserving output order.
      const deferred: number[] = [];
      const attempted: number[] = [];
      const quotes: MarketQuote[] = [];
      for (const [i, result] of results.entries()) {
        const index = order[i]!;
        if (result.status === 'fulfilled') quotes[index] = result.value;
        else if (result.reason instanceof JanusServiceError && result.reason.code === 'RATE_LIMITED') {
          deferred.push(index);
          continue;
        }
        attempted.push(index);
      }
      order = [...deferred, ...attempted];
      onQuotes(quotes.filter(Boolean));
    }
    const timer = setInterval(poll, context.quotePollMs ?? 5_000);
    timer.unref();
    const stop = () => {
      clearInterval(timer);
      controller.abort();
      polls.delete(stop);
    };
    polls.add(stop);
    void poll();
    return stop;
  }

  function close() {
    for (const stream of streams.values()) stream.close();
    streams.clear();
    for (const stop of polls) stop();
  }

  return { subscribeBars, subscribeQuotes, close };
}
