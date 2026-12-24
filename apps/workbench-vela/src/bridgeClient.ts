import {
  AssistantEventSchema, type AssistantEvent, BridgeQuoteEventFrameSchema, BridgeServerCommandSchema, BridgeStreamEventFrameSchema,
  formatMarketId, JanusErrorCodeSchema, JanusServiceError, SubscribeBarsRequestSchema,
  SubscribeQuotesRequestSchema, type BridgeCommandResult, type BridgeServerCommand,
  type LiveStreamEvent, type MarketQuote, type SubscribeBarsRequest, type SubscribeQuotesRequest,
} from '@tragent-janus/protocol';

export function bridgeEndpoint(bridgeUrl: string, token: string): string {
  // Check the spelling too: URL normalizes IPv4 shorthands, escapes and integer hosts.
  if (!/^ws:\/\/127\.0\.0\.1(:\d{1,5})?(\/ws|\/)?$/.test(bridgeUrl)) {
    throw new JanusServiceError('INVALID_PARAMS', '仅支持 ws://127.0.0.1 本机桥', 400);
  }
  const url = new URL(bridgeUrl);
  if (!token.trim()) throw new JanusServiceError('UNAUTHORIZED', '请输入配对令牌', 401);
  url.pathname = '/ws';
  url.searchParams.set('token', token);
  return url.href;
}

type Handler = (command: BridgeServerCommand) => unknown | Promise<unknown>;
type Method = 'assistant_list' | 'assistant_start' | 'assistant_stop' | 'review_status' | 'release_review' | 'workbench_register' | 'get_bars' | 'get_indicators' | 'inspect_as_of'
  | 'get_mark_price' | 'get_recent_trades' | 'get_order_book' | 'get_market_analysis' | 'search_symbols' | 'subscribe_bars' | 'unsubscribe_bars'
  | 'subscribe_quotes' | 'unsubscribe_quotes';
type Pending = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
};

function disconnected() {
  return new JanusServiceError('WORKBENCH_DISCONNECTED', '本机桥连接已断开', 503);
}

export class BridgeClient {
  onAssistant?: (event: AssistantEvent) => void;
  private socket?: WebSocket;
  private ready = false;
  private readonly pending = new Map<string, Pending>();
  private readonly barListeners = new Map<string, (event: LiveStreamEvent) => void>();
  private readonly quoteListeners = new Map<string, (quotes: MarketQuote[]) => void>();
  private readonly clientId = crypto.randomUUID();

  constructor(private readonly handler: Handler, private readonly onClose: () => void) {}

  isConnected(): boolean {
    return this.ready && this.socket?.readyState === WebSocket.OPEN;
  }

  connect(bridgeUrl: string, token: string): Promise<void> {
    const endpoint = bridgeEndpoint(bridgeUrl, token);
    this.disconnect();
    const socket = new WebSocket(endpoint);
    this.socket = socket;
    let commands = Promise.resolve();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('本机桥连接超时'));
        if (socket === this.socket) this.disconnect();
      }, 10_000);
      socket.onopen = async () => {
        clearTimeout(timeout);
        if (socket !== this.socket) return;
        try {
          await this.rpc('workbench_register', {
            clientId: this.clientId,
            capabilities: ['snapshot', 'drawings', 'replay', 'capture_chart', 'marks', 'chart_questions', 'review_guard'],
          });
          if (socket !== this.socket) throw disconnected();
          this.ready = true;
          resolve();
        } catch (error) {
          reject(error);
          if (socket === this.socket) this.disconnect();
        }
      };
      socket.onclose = () => {
        clearTimeout(timeout);
        reject(disconnected());
        if (this.socket === socket) this.disconnect();
      };
      socket.onerror = () => {
        clearTimeout(timeout);
        reject(new Error('连接失败，请检查本机桥地址、来源和令牌'));
        if (this.socket === socket) this.disconnect();
      };
      socket.onmessage = ({ data }) => {
        if (this.socket !== socket || typeof data !== 'string') return;
        let frame;
        try { frame = JSON.parse(data); } catch { return; }
        if (frame?.type === 'workbench_detached') { this.disconnect(); return; }
        if (frame?.type === 'assistant_event') {
          const parsed = AssistantEventSchema.safeParse(frame);
          if (parsed.success) this.onAssistant?.(parsed.data);
          return;
        }
        if (frame?.type === 'stream_event') {
          const parsed = BridgeStreamEventFrameSchema.safeParse(frame);
          if (parsed.success) this.barListeners.get(parsed.data.subscriptionId)?.(parsed.data.event);
          return;
        }
        if (frame?.type === 'quote_event') {
          const parsed = BridgeQuoteEventFrameSchema.safeParse(frame);
          if (parsed.success) this.quoteListeners.get(parsed.data.subscriptionId)?.(parsed.data.quotes);
          return;
        }
        if (frame?.type === 'command' && this.ready) {
          commands = commands.then(() => this.respond(socket, frame)).catch(() => socket.close());
          return;
        }
        const pending = this.pending.get(frame?.id);
        if (!pending) return;
        this.pending.delete(frame.id);
        clearTimeout(pending.timeout);
        if (frame.ok === true) pending.resolve(frame.result);
        else {
          const code = JanusErrorCodeSchema.safeParse(frame.error?.code);
          const retry = frame.error?.details?.retryAfterMs;
          const details = code.data === 'RATE_LIMITED' && Number.isFinite(retry) && retry > 0
            ? { retryAfterMs: retry } : undefined;
          pending.reject(new JanusServiceError(code.data ?? 'UPSTREAM_ERROR',
            String(frame.error?.message ?? '本机桥请求失败'), code.data === 'RATE_LIMITED' ? 429 : 500, details));
        }
      };
    });
  }

  disconnect(): void {
    const socket = this.socket;
    this.socket = undefined;
    this.barListeners.clear();
    this.quoteListeners.clear();
    socket?.close();
    for (const request of this.pending.values()) {
      clearTimeout(request.timeout);
      request.reject(disconnected());
    }
    this.pending.clear();
    const wasReady = this.ready;
    this.ready = false;
    if (wasReady) this.onClose();
  }

  subscribeBars(req: SubscribeBarsRequest, onEvent: (event: LiveStreamEvent) => void): () => void {
    const params = SubscribeBarsRequestSchema.parse(req);
    const { subscriptionId = crypto.randomUUID(), market, timeframe } = params;
    const marketId = formatMarketId(market);
    const listener = (event: LiveStreamEvent) => {
      if (event.timeframe !== timeframe || formatMarketId(event.market) !== marketId) return;
      if (event.type === 'live_bar' && (event.meta.asOfMs !== null ||
          event.meta.timeframe !== timeframe || formatMarketId(event.meta.market) !== marketId)) return;
      onEvent(event);
    };
    // Install before sending: a status or bar may arrive before the RPC acknowledgement.
    this.barListeners.set(subscriptionId, listener);
    void this.rpc('subscribe_bars', { ...params, subscriptionId }).catch(() => {
      if (this.barListeners.get(subscriptionId) !== listener) return;
      this.unsubscribeBars(subscriptionId);
      onEvent({ type: 'stream_status', market, timeframe, state: 'error' });
    });
    return () => {
      if (this.barListeners.get(subscriptionId) === listener) this.unsubscribeBars(subscriptionId);
    };
  }

  unsubscribeBars(subscriptionId: string): void {
    if (this.barListeners.delete(subscriptionId) && this.isConnected()) {
      void this.rpc('unsubscribe_bars', { subscriptionId }).catch(() => {});
    }
  }

  subscribeQuotes(req: SubscribeQuotesRequest, onQuotes: (quotes: MarketQuote[]) => void): () => void {
    const params = SubscribeQuotesRequestSchema.parse(req);
    const { subscriptionId = crypto.randomUUID() } = params;
    const ids = new Set(params.markets.map(formatMarketId));
    const listener = (quotes: MarketQuote[]) => {
      const batch = quotes.filter(q => ids.has(q.marketId) && q.marketId === formatMarketId(q.market));
      if (batch.length) onQuotes(batch);
    };
    this.quoteListeners.set(subscriptionId, listener);
    void this.rpc('subscribe_quotes', { ...params, subscriptionId }).catch(() => {
      if (this.quoteListeners.get(subscriptionId) === listener) this.unsubscribeQuotes(subscriptionId);
    });
    return () => {
      if (this.quoteListeners.get(subscriptionId) === listener) this.unsubscribeQuotes(subscriptionId);
    };
  }

  unsubscribeQuotes(subscriptionId: string): void {
    if (this.quoteListeners.delete(subscriptionId) && this.isConnected()) {
      void this.rpc('unsubscribe_quotes', { subscriptionId }).catch(() => {});
    }
  }

  rpc(method: Method, params: unknown): Promise<unknown> {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN || (!this.ready && method !== 'workbench_register')) {
      return Promise.reject(disconnected());
    }
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} 请求超时`));
      }, 20_000);
      this.pending.set(id, { resolve, reject, timeout });
      try {
        socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timeout);
        reject(error);
      }
    });
  }

  private async respond(socket: WebSocket, frame: BridgeServerCommand): Promise<void> {
    if (socket !== this.socket) return;
    const { commandId } = frame;
    const base = { type: 'command_result', commandId } as const;
    let reply: BridgeCommandResult;
    try {
      const result = await this.handler(BridgeServerCommandSchema.parse(frame));
      reply = { ...base, ok: true, result };
    } catch (err) {
      const error = err instanceof JanusServiceError
        ? { code: err.code, message: err.message, details: err.details }
        : { code: 'INVALID_PARAMS' as const, message: 'Invalid command or payload' };
      reply = { ...base, ok: false, error };
    }
    if (this.socket === socket && this.isConnected()) socket.send(JSON.stringify(reply));
  }
}
