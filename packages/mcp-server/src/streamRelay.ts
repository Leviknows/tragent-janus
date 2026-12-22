import { randomUUID } from 'node:crypto';
import {
  JanusServiceError,
  SubscribeBarsRequestSchema,
  SubscribeQuotesRequestSchema,
  UnsubscribeRequestSchema,
  type BridgeQuoteEventFrame,
  type BridgeStreamEventFrame,
  type MarketCoreService,
} from '@tragent-janus/protocol';
import { WebSocket } from 'ws';

type Subscriptions = Map<string, () => void>;

function unsubscribe(streams: Subscriptions, subscriptionId: string) {
  const stop = streams.get(subscriptionId);
  if (!stop) return false;
  streams.delete(subscriptionId);
  stop();
  return true;
}

export function createStreamRelay(ws: WebSocket, core: MarketCoreService) {
  const bars: Subscriptions = new Map();
  const quotes: Subscriptions = new Map();

  // Bridge shutdown also closes every socket and waits for its close event.
  ws.once('close', () => {
    for (const streams of [bars, quotes]) {
      for (const stop of streams.values()) {
        try {
          stop();
        } catch {
          // One failed teardown must not leave other streams running.
        }
      }
      streams.clear();
    }
  });

  function subscribe<T>(
    streams: Subscriptions,
    subscriptionId: string,
    start: (emit: (value: T) => void) => () => void,
    frame: (value: T) => BridgeStreamEventFrame | BridgeQuoteEventFrame,
  ) {
    unsubscribe(streams, subscriptionId);
    let active = false;
    const stop = start(value => {
      // A synchronous first event must follow the RPC reply and be dropped if start throws.
      const text = JSON.stringify(frame(value));
      queueMicrotask(() => {
        if (active && ws.readyState === WebSocket.OPEN) ws.send(text);
      });
    });
    active = true;
    streams.set(subscriptionId, () => {
      active = false;
      stop();
    });
    return { subscribed: true, subscriptionId };
  }

  return function handleStream(method: string, params: unknown) {
    switch (method) {
      case 'subscribe_bars': {
        const { subscriptionId = randomUUID(), ...subReq } = SubscribeBarsRequestSchema.parse(params);
        if (!core.subscribeBars) {
          throw new JanusServiceError('NOT_IMPLEMENTED_YET', 'Live bar streaming is unavailable', 501);
        }
        return subscribe(bars, subscriptionId, core.subscribeBars.bind(core, subReq),
          event => ({ type: 'stream_event', subscriptionId, event }));
      }
      case 'subscribe_quotes': {
        const { subscriptionId = randomUUID(), markets } = SubscribeQuotesRequestSchema.parse(params);
        if (!core.subscribeQuotes) {
          throw new JanusServiceError('NOT_IMPLEMENTED_YET', 'Live quote streaming is unavailable', 501);
        }
        return subscribe(quotes, subscriptionId, core.subscribeQuotes.bind(core, markets),
          quotes => ({ type: 'quote_event', subscriptionId, quotes }));
      }
      case 'unsubscribe_bars':
      case 'unsubscribe_quotes': {
        const { subscriptionId } = UnsubscribeRequestSchema.parse(params);
        const streams = method === 'unsubscribe_bars' ? bars : quotes;
        return { unsubscribed: unsubscribe(streams, subscriptionId), subscriptionId };
      }
    }
  };
}
