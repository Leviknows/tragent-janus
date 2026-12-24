import { assistantChannel, configuredProviders } from './assistant.js';
import { once } from 'node:events';
import {
  createServer, STATUS_CODES, type IncomingMessage, type Server, type ServerResponse,
} from 'node:http';
import {
  JanusServiceError, WorkbenchRegisterParamsSchema, type MarketCoreService,
} from '@tragent-janus/protocol';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { readMarket } from './reads.js';
import {
  assertLoopbackHost,
  extractToken,
  generatePairingToken,
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOriginHeader,
  safeJsonError,
  verifyTokenConstantTime,
} from './security.js';
import { createStreamRelay } from './streamRelay.js';
import { workbenchDisconnected, type WorkbenchHub } from './workbenchHub.js';

const MAX_HTTP_BYTES = 1_048_576;
const MAX_WS_BYTES = 8 * 1_048_576;

export interface LoopbackBridgeOptions {
  marketCore: MarketCoreService;
  workbenchHub?: WorkbenchHub;
  host?: string;
  port?: number;
  token?: string;
  allowedOrigins?: readonly string[];
  maxWsPayloadBytes?: number;
}

export interface LoopbackBridge {
  workbenchHub?: WorkbenchHub;
  host: '127.0.0.1';
  port: number;
  url: string;
  wsUrl: string;
  token: string;
  close(): Promise<void>;
}

function checkOrigin(req: IncomingMessage, port: number, allowedOrigins: readonly string[]) {
  if (
    req.headersDistinct.host?.length !== 1 ||
    !isAllowedLoopbackHostHeader(req.headers.host, port) ||
    !isAllowedLoopbackOriginHeader(req.headers.origin, port, allowedOrigins)
  ) {
    throw new JanusServiceError('FORBIDDEN_ORIGIN', 'Forbidden Host or Origin', 403);
  }
}

function requireToken(req: IncomingMessage, token: string, queryToken?: string | null) {
  if (!verifyTokenConstantTime(extractToken(req.headers, queryToken), token)) {
    throw new JanusServiceError('UNAUTHORIZED', 'Invalid or missing pairing token', 401);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new JanusServiceError('INVALID_PARAMS', 'Malformed JSON', 400);
  }
}

function checkBodySize(bytes: number) {
  if (bytes > MAX_HTTP_BYTES) throw new JanusServiceError('INVALID_PARAMS', 'Request exceeds 1 MiB', 413);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  checkBodySize(Number(req.headers['content-length'] ?? 0));
  const chunks: Buffer[] = [];
  let bytes = 0;
  // Keep the socket writable for a 413 response on chunked uploads.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    checkBodySize(bytes);
    chunks.push(chunk);
  }
  return parseJson(Buffer.concat(chunks).toString('utf8'));
}

async function routeHttp(req: IncomingMessage, core: MarketCoreService, token: string) {
  const target = req.url ?? '';
  const path = target.split('?', 1)[0] ?? '';
  if (req.method === 'GET' && path === '/health') {
    return { ok: true, service: 'tragent-janus-mcp-bridge', version: '0.1.0', mode: 'read-only' };
  }
  if (path.startsWith('/api/v1/')) requireToken(req, token);
  if (req.method === 'GET') {
    if (path === '/api/v1/symbols') {
      const query = new URLSearchParams(target.slice(path.length));
      return readMarket(core, 'search_symbols', {
        query: query.get('q') ?? query.get('query') ?? undefined,
        venue: query.get('venue') ?? undefined,
        listed: query.get('listed') === 'true' ? true : undefined,
        marketType: query.get('marketType') ?? undefined,
        limit: query.has('limit') ? Number(query.get('limit')) : undefined,
      });
    }
    const snapshot = /^\/api\/v1\/snapshots\/([^/]+)$/.exec(path);
    if (snapshot) return readMarket(core, 'get_snapshot', { snapshotVersion: snapshot[1] });
  }
  if (req.method === 'POST') {
    switch (path) {
      case '/api/v1/bars':
        return readMarket(core, 'get_bars', await readBody(req));
      case '/api/v1/indicators':
        return readMarket(core, 'get_indicators', await readBody(req));
      case '/api/v1/inspect-as-of':
        return readMarket(core, 'inspect_as_of', await readBody(req));
      case '/api/v1/analysis':
        return readMarket(core, 'get_market_analysis', await readBody(req));
    }
  }
  throw new JanusServiceError('INVALID_PARAMS', 'Route not found', 404);
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(text);
}

const MessageSchema = z.object({
  id: z.union([z.string(), z.number()]),
  method: z.string(),
  params: z.unknown().optional(),
});

interface WorkbenchConnection {
  hub: WorkbenchHub;
  socket?: WebSocket;
  cancelAssistant?: () => void;
}

function handleSocket(ws: WebSocket, core: MarketCoreService, workbench?: WorkbenchConnection) {
  const handleStream = createStreamRelay(ws, core);
  const assistant = assistantChannel(event => {
    if (ws.readyState === WebSocket.OPEN && workbench?.socket === ws) ws.send(JSON.stringify(event));
  });
  let clientId: string | undefined;
  ws.on('close', () => {
    assistant.cancel();
    // A reconnect may reuse the same clientId before the old socket closes.
    if (workbench?.socket === ws && clientId) {
      workbench.socket = undefined;
      workbench.hub.detachClient(clientId);
    }
  });
  // ws initiates a protocol close on frame errors (including maxPayload).
  ws.on('error', () => ws.close());
  ws.on('message', async data => {
    let id: string | number | null = null;
    let reply: string;
    try {
      const parsed = parseJson(data.toString());
      if (parsed && typeof parsed === 'object' && 'type' in parsed && parsed.type === 'command_result') {
        if (workbench?.socket === ws) workbench.hub.handleCommandResult(parsed);
        return;
      }
      const message = MessageSchema.parse(parsed);
      id = message.id;
      let result: unknown;
      if (message.method === 'workbench_register') {
        const params = WorkbenchRegisterParamsSchema.parse(message.params);
        if (!workbench) throw workbenchDisconnected();
        workbench.hub.attachClient(params.clientId, text => {
          if (ws.readyState === WebSocket.OPEN) ws.send(text);
        }, params.capabilities);
        workbench.cancelAssistant?.();
        if (workbench.socket && workbench.socket !== ws && workbench.socket.readyState === WebSocket.OPEN) {
          workbench.socket.send(JSON.stringify({ type: 'workbench_detached' }));
        }
        workbench.socket = ws;
        workbench.cancelAssistant = assistant.cancel;
        clientId = params.clientId;
        result = { registered: true, clientId };
      } else if (['assistant_list','assistant_start','assistant_stop','release_review','review_status'].includes(message.method)) {
        if (!workbench || workbench.socket !== ws || !clientId) throw workbenchDisconnected();
        if (message.method === 'assistant_list') result = [...configuredProviders().keys()];
        else if (message.method === 'review_status') result = workbench.hub.reviewLocked();
        else if (message.method === 'assistant_start') result = assistant.start(message.params);
        else {
          if (message.method === 'release_review') workbench.hub.releaseReview();
          else assistant.cancel();
          result = { ok: true };
        }
      } else if (message.method === 'ping') {
        result = { pong: true };
      } else {
        result = handleStream(message.method, message.params)
          ?? await readMarket(core, message.method, message.params);
      }
      reply = JSON.stringify({ id, ok: true, result });
    } catch (err) {
      reply = JSON.stringify({ id, ok: false, error: safeJsonError(err).body.error });
    }
    if (ws.readyState === WebSocket.OPEN) ws.send(reply);
  });
}

async function shutdown(server: Server, sockets: WebSocketServer): Promise<void> {
  const closed = Promise.all([once(server, 'close'), once(sockets, 'close')]);
  server.close();
  sockets.close();
  for (const client of sockets.clients) client.close(1001);
  // A stalled upload or a peer ignoring the close frame must not block CLI exit.
  const timeout = setTimeout(() => {
    server.closeAllConnections();
    for (const client of sockets.clients) client.terminate();
  }, 2_000).unref();
  try {
    await closed;
  } finally {
    clearTimeout(timeout);
  }
}

async function listen(server: Server, host: string, port: number): Promise<number> {
  assertLoopbackHost(host);
  server.listen(port, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing bridge address');
  return address.port;
}

export function createLoopbackBridge({
  marketCore,
  workbenchHub,
  host = '127.0.0.1',
  port = 0,
  token = generatePairingToken(),
  allowedOrigins = [],
  maxWsPayloadBytes = MAX_WS_BYTES,
}: LoopbackBridgeOptions): Promise<LoopbackBridge> {
  assertLoopbackHost(host);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('Bridge port must be an integer between 0 and 65535');
  }
  if (!Number.isSafeInteger(maxWsPayloadBytes) || maxWsPayloadBytes < 1) {
    throw new Error('maxWsPayloadBytes must be a positive safe integer');
  }
  if (!token.trim()) throw new Error('Bridge token cannot be empty');
  // Handle missing Host ourselves so it gets the same JSON 403 as a spoofed Host.
  const server = createServer({ requireHostHeader: false });
  return listen(server, host, port).then(boundPort => {
    server.on('request', async (req, res) => {
      try {
        checkOrigin(req, boundPort, allowedOrigins);
        res.setHeader('Vary', 'Origin');
        if (req.headers.origin) res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        if (req.method === 'OPTIONS') {
          res.writeHead(204, {
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Janus-Token',
          });
          res.end();
          return;
        }
        sendJson(res, 200, await routeHttp(req, marketCore, token));
      } catch (err) {
        const { statusCode, body } = safeJsonError(err);
        if (statusCode === 413) {
          req.resume();
          res.setHeader('Connection', 'close');
        }
        sendJson(res, statusCode, body);
      }
    });

    const sockets = new WebSocketServer({ noServer: true, maxPayload: maxWsPayloadBytes });
    const workbench = workbenchHub && { hub: workbenchHub };
    server.on('upgrade', (req, socket, head) => {
      try {
        checkOrigin(req, boundPort, allowedOrigins);
        const target = req.url ?? '';
        if (target !== '/ws' && !target.startsWith('/ws?')) {
          throw new JanusServiceError('INVALID_PARAMS', 'Route not found', 404);
        }
        const query = new URLSearchParams(target.slice('/ws'.length));
        requireToken(req, token, query.get('token'));
        sockets.handleUpgrade(req, socket, head, ws => handleSocket(ws, marketCore, workbench));
      } catch (err) {
        const { statusCode } = safeJsonError(err);
        socket.on('error', () => socket.destroy());
        socket.end(
          `HTTP/1.1 ${statusCode} ${STATUS_CODES[statusCode]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
          () => socket.destroy(),
        );
      }
    });

    let closing: Promise<void> | undefined;
    const authority = `${host}:${boundPort}`;
    return {
      host, port: boundPort, token, workbenchHub,
      url: `http://${authority}`,
      wsUrl: `ws://${authority}/ws`,
      close: () => closing ??= shutdown(server, sockets),
    };
  });
}
