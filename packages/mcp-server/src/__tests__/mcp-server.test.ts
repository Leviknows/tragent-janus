import { on, once } from 'node:events';
import { request, type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  BridgeQuoteEventFrameSchema,
  BridgeStreamEventFrameSchema,
  JanusServiceError,
  type BarSnapshot,
  type IndicatorSeries,
  type JanusErrorCode,
  type LiveStreamEvent,
  type MarketCoreService,
  type MarketQuote,
  type SymbolCatalogEntry,
} from '@tragent-janus/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  assertLoopbackHost,
  createJanusMcpServer,
  createLoopbackBridge,
  extractToken,
  generatePairingToken,
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOriginHeader,
  safeJsonError,
  verifyTokenConstantTime,
  type LoopbackBridge,
  type LoopbackBridgeOptions,
} from '../index.js';

const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;
const query = { market, timeframe: '1m', asOfMs: 60_000 } as const;
const snapshotVersion = 'a'.repeat(64);
const indicators = [{ kind: 'ema', params: { period: 1 } }] as const;
const snapshot: BarSnapshot = {
  meta: {
    ...query, snapshotVersion, fromMs: 0, toMs: 59_999, barCount: 1,
    hasUnclosedTail: false, gaps: [], generatedAtMs: 61_000,
  },
  bars: [{
    openMs: 0, closeMs: 59_999, open: 2, high: 4, low: 1, close: 3, volume: 5, closed: true,
  }],
};
const series: IndicatorSeries[] = [{
  spec: { ...indicators[0], id: 'ema-1', source: 'canonical', pane: 'overlay' },
  snapshotVersion,
  points: [{ openMs: 0, values: { value: 3 } }],
}];
const analysisOptions = { detectors: ['divergences'], divergenceLeft: 3 };
const analysis = { meta: snapshot.meta, divergences: [] };

const marketCore: MarketCoreService = {
  async getBars(request) {
    expect(request).toEqual({ ...query, limit: 200, includeUnclosed: true });
    return snapshot;
  },
  async getSnapshot(version) {
    return version === snapshotVersion ? snapshot : null;
  },
  async getIndicators(request) {
    expect(request).toEqual('snapshotVersion' in request
      ? { snapshotVersion, indicators }
      : { ...query, limit: 200, includeUnclosed: true, indicators });
    return { meta: snapshot.meta, series };
  },
  async inspectAsOf(request) {
    expect(request).toEqual({ ...query, limit: 200, indicators });
    return { snapshot, indicators: series };
  },
  async getMarketAnalysis(request) {
    expect(request).toMatchObject({
      ...('snapshotVersion' in request ? { snapshotVersion } : { ...query, limit: 200, includeUnclosed: true }),
      ...analysisOptions, divergenceRsiPeriod: 14, includeHiddenDivergences: false,
    });
    return analysis;
  },
};

async function connectMcp(core = marketCore) {
  const server = createJanusMcpServer({ marketCore: core });
  const client = new Client({ name: 'janus-test', version: '1.0.0' });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  onTestFinished(() => server.close());
  onTestFinished(() => client.close());
  await server.connect(serverSide);
  await client.connect(clientSide);
  return client;
}

async function expectMcpError(
  client: Client, name: string, params: Record<string, unknown>, code: JanusErrorCode,
) {
  const response = CallToolResultSchema.parse(await client.callTool({ name, arguments: params }));
  expect(response.isError).toBe(true);
  const [item] = response.content;
  if (item?.type !== 'text') throw new Error('Expected a text error');
  expect(JSON.parse(item.text)).toMatchObject({ error: { code, message: expect.any(String) } });
}

async function startBridge(options: Partial<LoopbackBridgeOptions> = {}) {
  const bridge = await createLoopbackBridge({ marketCore, ...options });
  onTestFinished(() => bridge.close());
  return bridge;
}

async function http(
  bridge: LoopbackBridge,
  path: string,
  headers: OutgoingHttpHeaders = {},
  body?: string,
  method = body === undefined ? 'GET' : 'POST',
) {
  const req = request(bridge.url + path, { method, headers });
  const response = once(req, 'response');
  req.end(body);
  const [res] = await response as [IncomingMessage];
  let text = '';
  for await (const chunk of res.setEncoding('utf8')) text += chunk;
  return { status: res.statusCode, headers: res.headers, body: text && JSON.parse(text) };
}

async function connectWs(url: string, headers: OutgoingHttpHeaders = {}) {
  const ws = new WebSocket(url, { headers });
  await once(ws, 'open');
  onTestFinished(() => ws.terminate());
  return ws;
}

async function rpc(ws: WebSocket, message: string | object) {
  const reply = once(ws, 'message');
  ws.send(typeof message === 'string' ? message : JSON.stringify(message));
  const [data] = await reply;
  return JSON.parse(data.toString());
}

const reads = [
  { name: 'get_bars', params: query, expected: snapshot, path: '/api/v1/bars' },
  {
    name: 'get_snapshot', params: { snapshotVersion }, expected: snapshot,
    path: `/api/v1/snapshots/${snapshotVersion}`,
  },
  {
    name: 'get_indicators', params: { snapshotVersion, indicators },
    expected: { meta: snapshot.meta, series }, path: '/api/v1/indicators',
  },
  {
    name: 'get_indicators', params: { ...query, indicators },
    expected: { meta: snapshot.meta, series }, path: '/api/v1/indicators',
  },
  {
    name: 'inspect_as_of', params: { ...query, indicators },
    expected: { snapshot, indicators: series }, path: '/api/v1/inspect-as-of',
  },
  {
    name: 'get_market_analysis', params: { snapshotVersion, ...analysisOptions },
    expected: analysis, path: '/api/v1/analysis',
  },
  {
    name: 'get_market_analysis', params: { ...query, ...analysisOptions },
    expected: analysis, path: '/api/v1/analysis',
  },
];

describe('loopback security', () => {
  it('binds only to the IPv4 loopback literal', () => {
    assertLoopbackHost('127.0.0.1');
    for (const host of ['::', '::1', 'localhost', '0.0.0.0', '192.168.1.10', '127.0.0.2']) {
      expect(() => assertLoopbackHost(host)).toThrow();
    }
  });

  it('requires an exact loopback authority with the listening port', () => {
    for (const host of ['127.0.0.1:5179', 'LOCALHOST:5179', '[::1]:5179']) {
      expect(isAllowedLoopbackHostHeader(host, 5179)).toBe(true);
    }
    for (const host of [
      undefined, 'evil.com', '127.0.0.1.evil.com:5179', 'user@localhost:5179',
      'localhost', 'localhost:5173', '127.1:5179', '127.0.0.1:05179',
    ]) {
      expect(isAllowedLoopbackHostHeader(host, 5179)).toBe(false);
    }
  });

  it('allows absent Origin, the bound port and explicit additional loopback origins only', () => {
    const vite = 'http://127.0.0.1:5179';
    for (const origin of [undefined, 'http://localhost:7000', 'http://127.0.0.1:7000', 'http://[::1]:7000']) {
      expect(isAllowedLoopbackOriginHeader(origin, 7000)).toBe(true);
    }
    expect(isAllowedLoopbackOriginHeader(vite, 7000)).toBe(false);
    expect(isAllowedLoopbackOriginHeader(vite, 7000, [vite])).toBe(true);
    expect(isAllowedLoopbackOriginHeader('http://localhost:5179', 7000, [vite])).toBe(false);
    for (const origin of [
      '', 'null', 'javascript:alert(1)', 'https://evil.com', 'https://localhost:7000',
      'http://127.0.0.1.evil.com:7000', 'http://user@localhost:7000', 'http://127.1:7000',
      'http://localhost:7000/', 'http://localhost:7000?x', 'http://localhost:7000#x',
    ]) {
      expect(isAllowedLoopbackOriginHeader(origin, 7000, [origin])).toBe(false);
    }
  });

  it('extracts the supported credentials and compares tokens as UTF-8', () => {
    const token = generatePairingToken();
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(generatePairingToken()).not.toBe(token);
    expect(extractToken({ authorization: 'Bearer abc' }, 'other')).toBe('abc');
    expect(extractToken({ 'x-janus-token': 'xyz' })).toBe('xyz');
    expect(extractToken({}, 'ws')).toBe('ws');
    expect(extractToken({ authorization: 'Basic abc' })).toBeUndefined();
    expect(verifyTokenConstantTime(token, token)).toBe(true);
    expect(verifyTokenConstantTime('é', 'a')).toBe(false);
    expect(verifyTokenConstantTime(undefined, token)).toBe(false);
    expect(verifyTokenConstantTime('', '')).toBe(false);
  });

  it('preserves the public service error and its status', () => {
    const err = new JanusServiceError('RATE_LIMITED', 'Slow down', 429, { retryMs: 100 });
    expect(safeJsonError(err)).toEqual({
      statusCode: 429,
      body: { error: { code: 'RATE_LIMITED', message: 'Slow down', details: { retryMs: 100 } } },
    });
  });
});

describe('stdio MCP tools over the SDK transport', () => {
  it('lists eight reads and eight workbench writes without trading tools or owner privileges', async () => {
    const client = await connectMcp();
    const { tools } = await client.listTools();
    const names = tools.map(tool => tool.name);
    const readOnly = [
      'get_bars', 'get_snapshot', 'get_indicators', 'inspect_as_of', 'get_market_analysis',
      'get_viewport_snapshot', 'capture_chart', 'get_chart_question',
    ];
    expect(tools).toHaveLength(16);
    expect(names).toEqual([
      ...readOnly, 'reply_to_chart_question', 'set_market', 'draw', 'update_drawing', 'remove_drawing',
      'set_marks', 'replay_to', 'exit_replay',
    ]);
    for (const trading of ['place_order', 'buy', 'sell', 'cancel_order', 'get_balance']) {
      expect(names).not.toContain(trading);
    }
    for (const tool of tools) {
      if (readOnly.includes(tool.name)) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
      } else {
        expect(tool.annotations).toMatchObject({
          readOnlyHint: false, openWorldHint: false, destructiveHint: tool.name === 'remove_drawing',
        });
      }
      if (tool.name === 'update_drawing' || tool.name === 'remove_drawing') {
        expect(tool.inputSchema.properties?.caller).toMatchObject({ enum: ['agent', 'mcp'] });
      }
    }
    expect(tools[2]?.inputSchema).toMatchObject({
      type: 'object',
      required: ['indicators'],
      properties: {
        snapshotVersion: { type: 'string' }, market: { type: 'object' },
        timeframe: { type: 'string' }, indicators: { type: 'array' },
      },
    });
    expect(tools[4]?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        snapshotVersion: { type: 'string' }, market: { type: 'object' },
        timeframe: { type: 'string' }, detectors: { type: 'array' }, svpRows: { type: 'integer' },
      },
    });
  });

  it.each(reads)('returns the exact $name snapshot as text and structured data (#%#)', async ({
    name, params, expected,
  }) => {
    const client = await connectMcp();
    const response = await client.callTool({ name, arguments: params });
    expect(response.isError).toBeFalsy();
    expect(response.structuredContent).toEqual(expected);
    expect(response.content).toEqual([{ type: 'text', text: JSON.stringify(expected) }]);
  });

  it('returns JSON WORKBENCH_DISCONNECTED errors for all nine tools without a controller', async () => {
    const client = await connectMcp();
    const { tools } = await client.listTools();
    for (const { name } of tools.slice(-9)) {
      await expectMcpError(client, name, {}, 'WORKBENCH_DISCONNECTED');
    }
  });

  it.each([
    ['get_snapshot', { snapshotVersion: 'b'.repeat(64) }, 'SNAPSHOT_NOT_FOUND'],
    ['get_snapshot', { snapshotVersion: 'bad' }, 'INVALID_PARAMS'],
    ['get_bars', { ...query, limit: 0 }, 'INVALID_PARAMS'],
    ['get_indicators', { indicators }, 'INVALID_PARAMS'],
    ['get_indicators', { snapshotVersion: 'not-a-sha', ...query, indicators }, 'INVALID_PARAMS'],
    ['inspect_as_of', { ...query, asOfMs: null }, 'INVALID_PARAMS'],
  ] as const)('returns JSON errors for %s (#%#)', async (name, params, code) => {
    const client = await connectMcp();
    await expectMcpError(client, name, params, code);
  });

  it('keeps unexpected service failures private', async () => {
    const client = await connectMcp({
      ...marketCore, async getBars() { throw new Error('private diagnostic'); },
    });
    const response = await client.callTool({ name: 'get_bars', arguments: query });
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response)).not.toContain('private diagnostic');
  });
});

describe('HTTP bridge', () => {
  it('rejects non-loopback binding synchronously', () => {
    for (const host of ['0.0.0.0', '192.168.1.10']) {
      expect(() => createLoopbackBridge({ host, marketCore })).toThrow(/127\.0\.0\.1/);
    }
  });

  it('rejects an invalid port before listening', () => {
    for (const port of [-1, 65536, 42.5]) {
      expect(() => createLoopbackBridge({ marketCore, port })).toThrow(/port/);
    }
  });

  it('returns only public health data on the assigned port', async () => {
    const bridge = await startBridge();
    expect(bridge.port).toBeGreaterThan(0);
    expect(bridge.url).toBe(`http://127.0.0.1:${bridge.port}`);
    const { status, body } = await http(bridge, '/health', { Host: `localhost:${bridge.port}` });
    expect(status).toBe(200);
    expect(body).toEqual({
      ok: true, service: 'tragent-janus-mcp-bridge', version: '0.1.0', mode: 'read-only',
    });
    expect(JSON.stringify(body)).not.toContain(bridge.token);
  });

  it('checks Host and Origin before health, authentication and preflight', async () => {
    const bridge = await startBridge();
    const noHost = request(bridge.url + '/health', { setHost: false });
    const response = once(noHost, 'response');
    noHost.end();
    const [res] = await response as [IncomingMessage];
    res.resume();
    expect(res.statusCode).toBe(403);
    for (const Host of ['evil.com', '127.0.0.1.evil.com', `user@localhost:${bridge.port}`]) {
      expect(await http(bridge, '/health', { Host })).toMatchObject({
        status: 403, body: { error: { code: 'FORBIDDEN_ORIGIN' } },
      });
    }
    for (const method of ['POST', 'OPTIONS']) {
      const response = await http(bridge, '/api/v1/bars', { Origin: 'https://evil.com' }, '', method);
      expect(response).toMatchObject({ status: 403, body: { error: { code: 'FORBIDDEN_ORIGIN' } } });
      expect(response.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('allows preflight for a configured Vite origin without a token', async () => {
    const Origin = 'http://127.0.0.1:5179';
    const bridge = await startBridge({ allowedOrigins: [Origin] });
    const preflight = await http(bridge, '/api/v1/bars', {
      Origin, 'Access-Control-Request-Method': 'POST',
    }, undefined, 'OPTIONS');
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(Origin);
    expect(preflight.headers['access-control-allow-headers']).toMatch(/X-Janus-Token/i);
    const response = await http(bridge, '/health', { Origin: bridge.url });
    expect(response.headers['access-control-allow-origin']).toBe(bridge.url);
  });

  it('rejects other loopback ports until explicitly allowed on HTTP and WS', async () => {
    const bridge = await startBridge();
    const Origin = 'http://localhost:' + (bridge.port === 5179 ? 5173 : 5179);
    expect((await http(bridge, '/health', { Origin })).status).toBe(403);
    const headers = { Origin, 'X-Janus-Token': bridge.token };
    await expect(connectWs(bridge.wsUrl, headers)).rejects.toThrow('Unexpected server response: 403');
  });

  it('rejects missing, wrong and query-string credentials on API routes', async () => {
    const bridge = await startBridge();
    const path = '/api/v1/bars';
    for (const response of [
      await http(bridge, path),
      await http(bridge, path, { Authorization: 'Bearer wrong' }, '{}'),
      await http(bridge, path + '?token=' + bridge.token, {}, '{}'),
      await http(bridge, '/api/v1/analysis', {}, '{}'),
      await http(bridge, '/api/v1/symbols?token=' + bridge.token),
    ]) {
      expect(response).toMatchObject({ status: 401, body: { error: { code: 'UNAUTHORIZED' } } });
    }
  });

  it.each(reads)('matches MCP on $path (#%#)', async ({ name, params, path, expected }) => {
    const bridge = await startBridge();
    const client = await connectMcp();
    const mcp = await client.callTool({ name, arguments: params });
    const headers: Record<string, string> = name === 'get_bars'
      ? { Authorization: `Bearer ${bridge.token}` } : { 'X-Janus-Token': bridge.token };
    const body = name === 'get_snapshot' ? undefined : JSON.stringify(params);
    const result = await http(bridge, path, headers, body);
    expect(result.status).toBe(200);
    expect(result.body).toEqual(expected);
    expect(result.body).toEqual(mcp.structuredContent);
  });

  it('returns JSON errors for invalid input, missing snapshots and unknown paths', async () => {
    const bridge = await startBridge();
    const headers = { 'X-Janus-Token': bridge.token };
    for (const body of ['{', '{}']) {
      expect(await http(bridge, '/api/v1/bars', headers, body)).toMatchObject({
        status: 400, body: { error: { code: 'INVALID_PARAMS' } },
      });
    }
    expect(await http(bridge, '/api/v1/snapshots/' + 'b'.repeat(64), headers)).toMatchObject({
      status: 404, body: { error: { code: 'SNAPSHOT_NOT_FOUND' } },
    });
    expect(await http(bridge, '/api/v1/unknown', headers)).toMatchObject({
      status: 404, body: { error: { message: expect.any(String) } },
    });
  });

  it('limits fixed and chunked bodies by bytes and remains available', async () => {
    const bridge = await startBridge();
    const headers = { 'X-Janus-Token': bridge.token };
    const body = 'é'.repeat(524_289);
    // An oversized Content-Length must be rejected on headers alone. Uploading
    // the body races the server's Connection: close and can raise EPIPE.
    const path = '/api/v1/bars';
    for (const res of [
      await http(bridge, path, { ...headers, 'Content-Length': String(Buffer.byteLength(body)) }, ''),
      await http(bridge, path, { ...headers, 'Transfer-Encoding': 'chunked' }, body),
    ]) {
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('INVALID_PARAMS');
    }
    const exact = JSON.stringify(query).padEnd(1_048_576);
    expect((await http(bridge, path, headers, exact)).body).toEqual(snapshot);
    expect((await http(bridge, '/health')).status).toBe(200);
  });
});

describe('market analysis and symbol catalog', () => {
  it.each(['get_order_book', 'get_recent_trades'])('serves %s through the paired WS bridge and rejects replay queries', async method => {
    const getOrderBook = vi.fn<NonNullable<MarketCoreService['getOrderBook']>>(async () => ({
      market, bids: [['10', '1']], asks: [['11', '2']], receivedAtMs: 100, eventMs: null,
    }));
    const getRecentTrades = vi.fn(async () => ({ market, receivedAtMs: 100, trades: [] }));
    const core = { ...marketCore, getOrderBook, getRecentTrades };
    const bridge = await startBridge({ marketCore: core });
    const ws = await connectWs(bridge.wsUrl, { 'X-Janus-Token': bridge.token });
    for (const params of [query, { market, asOfMs: 0 }, { market, url: 'https://example.com' },
      { market: { ...market, symbol: 'BTC&limit=100' } }]) {
      expect(await rpc(ws, { id: 1, method, params })).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } });
    }
    expect(getOrderBook).not.toHaveBeenCalled();
    expect(getRecentTrades).not.toHaveBeenCalled();
    const depth = method === 'get_order_book';
    expect(await rpc(ws, { id: 2, method, params: { market } })).toMatchObject({
      id: 2, ok: true, result: depth ? { market, bids: [['10', '1']], asks: [['11', '2']] } : { market, trades: [] },
    });
    expect(depth ? getOrderBook : getRecentTrades).toHaveBeenCalledWith({ market });
    const client = await connectMcp(core);
    expect((await client.listTools()).tools.some(tool => tool.name === method)).toBe(false);
  });

  it('rejects a malformed snapshotVersion on all transports without querying live bars', async () => {
    const getMarketAnalysis = vi.fn(async () => analysis);
    const core = { ...marketCore, getMarketAnalysis };
    const client = await connectMcp(core);
    const bridge = await startBridge({ marketCore: core });
    const headers = { 'X-Janus-Token': bridge.token };
    const ws = await connectWs(bridge.wsUrl, headers);
    const method = 'get_market_analysis';
    const params = { ...query, snapshotVersion: 'bad' };
    const error = { code: 'INVALID_PARAMS' } as const;

    await expectMcpError(client, method, params, error.code);
    expect(await http(bridge, '/api/v1/analysis', headers, JSON.stringify(params)))
      .toMatchObject({ status: 400, body: { error } });
    expect(await rpc(ws, { id: 1, method, params })).toMatchObject({ id: 1, ok: false, error });
    expect(getMarketAnalysis).not.toHaveBeenCalled();
  });

  it('shares symbol filters, defaults and response shape between HTTP and WS', async () => {
    const symbols: SymbolCatalogEntry[] = [{
      market, marketId: 'BINANCE:BTCUSDT', description: 'Bitcoin / Tether', exchange: 'Binance', type: 'crypto',
    }];
    const searchSymbols = vi.fn(async () => symbols);
    const bridge = await startBridge({ marketCore: { ...marketCore, searchSymbols } });
    const headers = { 'X-Janus-Token': bridge.token };
    const ws = await connectWs(bridge.wsUrl, headers);
    const method = 'search_symbols';
    const params = { query: 'BTC USDT', venue: 'binance', marketType: 'spot', limit: 2 };
    for (const key of ['q', 'query']) {
      const path = `/api/v1/symbols?${key}=BTC%20USDT&venue=binance&marketType=spot&limit=2`;
      expect(await http(bridge, path, headers)).toMatchObject({ status: 200, body: { symbols } });
      expect(searchSymbols).toHaveBeenLastCalledWith(params);
    }
    expect(await rpc(ws, { id: 1, method, params })).toEqual({ id: 1, ok: true, result: { symbols } });
    expect(searchSymbols).toHaveBeenLastCalledWith(params);
    expect(await http(bridge, '/api/v1/symbols', headers)).toMatchObject({ status: 200, body: { symbols } });
    expect(searchSymbols).toHaveBeenLastCalledWith({ query: '', limit: 40 });
    expect(await rpc(ws, { id: 2, method })).toEqual({ id: 2, ok: true, result: { symbols } });
    expect(searchSymbols).toHaveBeenLastCalledWith({ query: '', limit: 40 });
    for (const limit of ['', 'bad', '101']) {
      expect(await http(bridge, '/api/v1/symbols?limit=' + limit, headers))
        .toMatchObject({ status: 400, body: { error: { code: 'INVALID_PARAMS' } } });
    }
    expect(searchSymbols).toHaveBeenCalledTimes(5);
  });

  it('reports NOT_IMPLEMENTED_YET when optional core methods are unavailable', async () => {
    const core = { ...marketCore, getMarketAnalysis: undefined };
    const bridge = await startBridge({ marketCore: core });
    const headers = { 'X-Janus-Token': bridge.token };
    const ws = await connectWs(bridge.wsUrl, headers);
    const code = 'NOT_IMPLEMENTED_YET';
    await expectMcpError(await connectMcp(core), 'get_market_analysis', query, code);
    for (const response of [
      await http(bridge, '/api/v1/analysis', headers, JSON.stringify(query)),
      await http(bridge, '/api/v1/symbols', headers),
    ]) {
      expect(response).toMatchObject({ status: 501, body: { error: { code } } });
    }
    for (const [method, params, message] of [
      ['get_market_analysis', query, 'Market analysis is unavailable'],
      ['search_symbols', {}, 'Symbol search is unavailable'],
      ['subscribe_bars', query, 'Live bar streaming is unavailable'],
      ['subscribe_quotes', { markets: [market] }, 'Live quote streaming is unavailable'],
    ] as const) {
      expect(await rpc(ws, { id: method, method, params }))
        .toEqual({ id: method, ok: false, error: { code, message } });
    }
  });
});

describe('WebSocket live streams', () => {
  const bars = { market, timeframe: '1m' } as const;
  const status: LiveStreamEvent = { type: 'stream_status', ...bars, state: 'connecting' };
  const quotes: MarketQuote[] = [{ market, marketId: 'BINANCE:BTCUSDT', last: 3, timeMs: 60_000 }];

  async function connectStreams(methods: Pick<MarketCoreService, 'subscribeBars' | 'subscribeQuotes'>) {
    const bridge = await startBridge({ marketCore: { ...marketCore, ...methods } });
    const ws = await connectWs(bridge.wsUrl, { 'X-Janus-Token': bridge.token });
    return { bridge, ws };
  }

  it('acknowledges a generated ID before synchronous status and relays live bars until unsubscribe', async () => {
    const stop = vi.fn();
    const subscribeBars = vi.fn<NonNullable<MarketCoreService['subscribeBars']>>((_req, emit) => {
      emit(status);
      return stop;
    });
    const { ws } = await connectStreams({ subscribeBars });
    // The acknowledgement and initial status can arrive in one TCP read.
    const messages = on(ws, 'message', { close: ['close'] });
    const nextFrame = async () => JSON.parse((await messages.next()).value[0].toString());
    ws.send(JSON.stringify({ id: 1, method: 'subscribe_bars', params: { ...bars, indicators } }));
    const reply = await nextFrame();
    expect(reply).toEqual({
      id: 1, ok: true, result: { subscribed: true, subscriptionId: expect.stringMatching(/^[\da-f-]{36}$/) },
    });
    const { subscriptionId } = reply.result;
    expect(subscribeBars).toHaveBeenCalledWith({ ...bars, indicators, limit: 320 }, expect.any(Function));
    expect(BridgeStreamEventFrameSchema.parse(await nextFrame()))
      .toEqual({ type: 'stream_event', subscriptionId, event: status });

    const emit = subscribeBars.mock.calls[0]![1];
    const event: LiveStreamEvent = {
      type: 'live_bar', ...bars, bar: snapshot.bars[0]!, meta: snapshot.meta, indicators: series,
    };
    emit(event);
    expect(BridgeStreamEventFrameSchema.parse(await nextFrame()))
      .toEqual({ type: 'stream_event', subscriptionId, event });
    const method = 'unsubscribe_bars';
    expect(await rpc(ws, { id: 2, method, params: { subscriptionId } }))
      .toEqual({ id: 2, ok: true, result: { unsubscribed: true, subscriptionId } });
    emit(event);
    expect(await rpc(ws, { id: 3, method, params: { subscriptionId } }))
      .toEqual({ id: 3, ok: true, result: { unsubscribed: false, subscriptionId } });
    expect(stop).toHaveBeenCalledOnce();
  });

  it('relays quotes with the requested ID and stops the feed exactly once', async () => {
    const stop = vi.fn();
    const subscribeQuotes = vi.fn<NonNullable<MarketCoreService['subscribeQuotes']>>(() => stop);
    const { ws } = await connectStreams({ subscribeQuotes });
    const subscriptionId = 'watchlist';
    const params = { subscriptionId, markets: [market] };
    expect(await rpc(ws, { id: 1, method: 'subscribe_quotes', params }))
      .toEqual({ id: 1, ok: true, result: { subscribed: true, subscriptionId } });
    expect(subscribeQuotes).toHaveBeenCalledWith([market], expect.any(Function));
    const incoming = once(ws, 'message');
    const emit = subscribeQuotes.mock.calls[0]![1];
    emit(quotes);
    const [raw] = await incoming;
    expect(BridgeQuoteEventFrameSchema.parse(JSON.parse(raw.toString())))
      .toEqual({ type: 'quote_event', subscriptionId, quotes });
    const method = 'unsubscribe_quotes';
    expect(await rpc(ws, { id: 2, method, params: { subscriptionId } }))
      .toEqual({ id: 2, ok: true, result: { unsubscribed: true, subscriptionId } });
    emit(quotes);
    expect(await rpc(ws, { id: 3, method, params: { subscriptionId } }))
      .toEqual({ id: 3, ok: true, result: { unsubscribed: false, subscriptionId } });
    expect(stop).toHaveBeenCalledOnce();
  });

  it.each([
    ['bars', bars],
    ['quotes', { markets: [market] }],
  ] as const)('stops the previous %s subscription before reusing its ID', async (kind, request) => {
    const first = vi.fn();
    const second = vi.fn();
    const start = vi.fn(() => second).mockReturnValueOnce(first);
    const { ws } = await connectStreams({ subscribeBars: start, subscribeQuotes: start });
    const subscriptionId = 'repeat';
    const params = { ...request, subscriptionId };
    for (const id of [1, 2]) {
      expect(await rpc(ws, { id, method: `subscribe_${kind}`, params }))
        .toEqual({ id, ok: true, result: { subscribed: true, subscriptionId } });
    }
    expect(first).toHaveBeenCalledOnce();
    expect(first.mock.invocationCallOrder[0]).toBeLessThan(start.mock.invocationCallOrder[1]!);
    expect(second).not.toHaveBeenCalled();
    await rpc(ws, { id: 3, method: `unsubscribe_${kind}`, params: { subscriptionId } });
    expect(second).toHaveBeenCalledOnce();
  });

  it('isolates IDs by socket and stream kind and cleans up on client close and bridge shutdown', async () => {
    const stopBars = vi.fn(() => { throw new Error('Failed to stop'); });
    const stopQuotes = vi.fn();
    const otherBars = vi.fn();
    const otherQuotes = vi.fn();
    const { bridge, ws } = await connectStreams({
      subscribeBars: vi.fn(() => otherBars).mockReturnValueOnce(stopBars),
      subscribeQuotes: vi.fn(() => otherQuotes).mockReturnValueOnce(stopQuotes),
    });
    const other = await connectWs(bridge.wsUrl, { 'X-Janus-Token': bridge.token });
    const subscriptionId = 'shared';
    for (const socket of [ws, other]) {
      expect(await rpc(socket, { id: 1, method: 'subscribe_bars', params: { ...bars, subscriptionId } }))
        .toMatchObject({ ok: true });
      expect(await rpc(socket, { id: 2, method: 'subscribe_quotes', params: { markets: [market], subscriptionId } }))
        .toMatchObject({ ok: true });
    }
    expect(stopBars).not.toHaveBeenCalled();
    expect(stopQuotes).not.toHaveBeenCalled();
    ws.close();
    await vi.waitFor(() => expect(stopQuotes).toHaveBeenCalledOnce());
    expect(stopBars).toHaveBeenCalledOnce();
    expect(otherBars).not.toHaveBeenCalled();
    expect(otherQuotes).not.toHaveBeenCalled();
    await bridge.close();
    expect(otherBars).toHaveBeenCalledOnce();
    expect(otherQuotes).toHaveBeenCalledOnce();
  });

  it('discards synchronous events from failed subscriptions and keeps the socket usable', async () => {
    const { ws } = await connectStreams({
      subscribeBars(_req, emit) { emit(status); throw new Error('private diagnostic'); },
      subscribeQuotes(_markets, emit) { emit(quotes); throw new Error('private diagnostic'); },
    });
    const subscriptionId = 'failed';
    for (const [kind, request] of [['bars', bars], ['quotes', { markets: [market] }]] as const) {
      const params = { ...request, subscriptionId };
      expect(await rpc(ws, { id: 1, method: `subscribe_${kind}`, params })).toEqual({
        id: 1, ok: false, error: { code: 'UPSTREAM_ERROR', message: 'Internal server error' },
      });
      expect(await rpc(ws, { id: 2, method: `unsubscribe_${kind}`, params: { subscriptionId } }))
        .toEqual({ id: 2, ok: true, result: { unsubscribed: false, subscriptionId } });
    }
    expect(await rpc(ws, { id: 3, method: 'ping' })).toEqual({ id: 3, ok: true, result: { pong: true } });
  });

  it('validates each stream request before looking up optional methods', async () => {
    const { ws } = await connectStreams({});
    for (const method of ['subscribe_bars', 'subscribe_quotes', 'unsubscribe_bars', 'unsubscribe_quotes']) {
      expect(await rpc(ws, { id: 1, method, params: { subscriptionId: '' } }))
        .toMatchObject({ id: 1, ok: false, error: { code: 'INVALID_PARAMS' } });
    }
  });
});

describe('WebSocket bridge', () => {
  it('validates workbench registration and reports when no hub is configured', async () => {
    const { wsUrl, token } = await startBridge();
    const ws = await connectWs(wsUrl, { 'X-Janus-Token': token });
    const method = 'workbench_register';
    expect(await rpc(ws, { id: 1, method, params: { clientId: '' } })).toMatchObject({
      id: 1, ok: false, error: { code: 'INVALID_PARAMS' },
    });
    expect(await rpc(ws, { id: 2, method, params: { clientId: 'chart' } })).toMatchObject({
      id: 2, ok: false, error: { code: 'WORKBENCH_DISCONNECTED' },
    });
  });

  it('rejects untrusted authorities, origins, credentials and wrong upgrade paths', async () => {
    const { wsUrl, token } = await startBridge();
    const auth = { 'X-Janus-Token': token };
    const denied = async (url: string, headers: OutgoingHttpHeaders, status: number) => {
      await expect(connectWs(url, headers)).rejects.toThrow(`Unexpected server response: ${status}`);
    };
    await denied(wsUrl, { Host: 'evil.com' }, 403);
    await denied(wsUrl, { Host: '127.0.0.1.evil.com', ...auth }, 403);
    await denied(wsUrl + '?token=' + token, { Origin: 'https://evil.com' }, 403);
    await denied(wsUrl, {}, 401);
    await denied(wsUrl, { Authorization: 'Bearer wrong' }, 401);
    await denied(wsUrl + '?token=wrong', {}, 401);
    await denied(wsUrl + '?token=' + token + '?extra', {}, 401);
    await denied(wsUrl + '/elsewhere', auth, 404);
  });

  it('supports both header formats and all read methods with matching ids', async () => {
    const { wsUrl, token } = await startBridge();
    const ws = await connectWs(wsUrl, { Authorization: `Bearer ${token}` });
    for (const [id, { name, params, expected }] of reads.entries()) {
      expect(await rpc(ws, { id, method: name, params })).toEqual({ id, ok: true, result: expected });
    }
    const second = await connectWs(wsUrl, { 'X-Janus-Token': token });
    expect(await rpc(second, { id: 'p', method: 'ping' })).toEqual({
      id: 'p', ok: true, result: { pong: true },
    });
  });

  it('accepts a query token with an allowed Origin and recovers from bad messages', async () => {
    const Origin = 'http://localhost:5173';
    const { wsUrl, token } = await startBridge({ allowedOrigins: [Origin] });
    const ws = await connectWs(wsUrl + '?token=' + token, { Origin });
    expect(await rpc(ws, '{')).toMatchObject({
      id: null, ok: false, error: { code: 'INVALID_PARAMS' },
    });
    for (const method of ['unknown', 'get_bars']) {
      expect(await rpc(ws, { id: 'a', method })).toMatchObject({
        id: 'a', ok: false, error: { code: 'INVALID_PARAMS' },
      });
    }
    expect(await rpc(ws, {
      id: 5, method: 'get_snapshot', params: { snapshotVersion: 'b'.repeat(64) },
    })).toMatchObject({ id: 5, ok: false, error: { code: 'SNAPSHOT_NOT_FOUND' } });
    expect(await rpc(ws, { id: 6, method: 'ping' })).toMatchObject({ id: 6, ok: true });
  });

  it('closes an oversized message with code 1009 and keeps serving other clients', async () => {
    const bridge = await startBridge({ maxWsPayloadBytes: 1_048_576 });
    const ws = await connectWs(bridge.wsUrl, { 'X-Janus-Token': bridge.token });
    const closed = once(ws, 'close');
    ws.send('x'.repeat(1_048_577));
    expect((await closed)[0]).toBe(1009);
    expect((await http(bridge, '/health')).status).toBe(200);
  });

  it('closes active sockets and allows repeated shutdown', async () => {
    const bridge = await startBridge();
    const ws = await connectWs(bridge.wsUrl, { 'X-Janus-Token': bridge.token });
    const closed = once(ws, 'close');
    await bridge.close();
    await closed;
    await bridge.close();
  });
});
