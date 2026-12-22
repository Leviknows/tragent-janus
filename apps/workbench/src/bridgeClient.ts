import {
  BridgeServerCommandSchema, JanusErrorCodeSchema, JanusServiceError,
  type BridgeCommandResult, type BridgeServerCommand,
} from '@tragent-janus/protocol';

export function bridgeEndpoint(bridgeUrl: string, token: string): string {
  // Check the spelling too: URL normalizes IPv4 shorthands, escapes and integer hosts.
  if (!/^ws:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?(\/ws|\/)?$/i.test(bridgeUrl)) {
    throw new JanusServiceError('INVALID_PARAMS', '仅支持本机 ws:// 地址', 400);
  }
  const url = new URL(bridgeUrl);
  if (url.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new JanusServiceError('INVALID_PARAMS', '仅支持本机 ws:// 地址', 400);
  }
  if (!token.trim()) throw new JanusServiceError('UNAUTHORIZED', '请输入配对令牌', 401);
  url.pathname = '/ws';
  url.searchParams.set('token', token);
  return url.href;
}

type Handler = (command: BridgeServerCommand) => unknown | Promise<unknown>;
type Method = 'workbench_register' | 'get_bars' | 'get_indicators' | 'inspect_as_of';
type Pending = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
};

function disconnected() {
  return new JanusServiceError('WORKBENCH_DISCONNECTED', '本机桥连接已断开', 503);
}

export class BridgeClient {
  private socket?: WebSocket;
  private ready = false;
  private readonly pending = new Map<string, Pending>();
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
            capabilities: ['snapshot', 'drawings', 'replay', 'capture_chart', 'marks'],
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
          pending.reject(new JanusServiceError(code.data ?? 'UPSTREAM_ERROR',
            String(frame.error?.message ?? '本机桥请求失败')));
        }
      };
    });
  }

  disconnect(): void {
    const socket = this.socket;
    this.socket = undefined;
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
