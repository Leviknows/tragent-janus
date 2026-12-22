import { afterEach, describe, expect, it, vi } from 'vitest';
import { DrawingSidecarStore, type TradeCanvasAdapter } from '@tragent-janus/adapter-tradecanvas';
import {
  BarSnapshotSchema, CaptureChartResponseSchema, formatMarketId, parseMarketId, ViewportSnapshotResponseSchema,
  type BridgeCommandName, type EventMarkOverlay, type PriceLineOverlay,
} from '@tragent-janus/protocol';
import { bridgeEndpoint, BridgeClient } from '../bridgeClient';
import { addOwnerDrawing, createCommandHandler } from '../commands';
import { localFixture } from '../localFixture';
import { createFeedBridge } from '../feedBridge';
import {
  CURATED_OFFLINE_SYMBOLS, CURATED_WATCHLISTS, drawingKey, fetchMarket,
  fetchMarketAnalysis, rewindCutoff, searchSymbolsBridge,
} from '../market';

const market = { venue: 'binance', marketType: 'perp', symbol: 'BTCUSDT' } as const;
afterEach(() => vi.unstubAllGlobals());

class Socket {
  static OPEN = 1;
  static current: Socket;
  readyState = 1;
  frames: Record<string, unknown>[] = [];
  constructor() { Socket.current = this; }
  send(data: string) { this.frames.push(JSON.parse(data)); }
  onopen!: () => void;
  onmessage!: (data: { data: string }) => void;
  onclose!: () => void;
  close() { this.readyState = 3; }
  receive(value: unknown) { this.onmessage({ data: JSON.stringify(value) }); }
}

describe('loopback bridge', () => {
  it('pairs with the IPv4 loopback bridge on /ws and encodes tokens', () => {
    const host = '127.0.0.1';
    const url = new URL(bridgeEndpoint(`ws://${host}:4444`, 'a+#&'));
    expect(url.pathname).toBe('/ws');
    expect(url.hostname).toBe(host);
    expect(url.searchParams.get('token')).toBe('a+#&');
  });

  it.each(['ws://localhost', 'ws://[::1]', 'ws://127.0.0.1.example.org', 'ws://example.org', 'ws://127.1', 'ws://2130706433',
    'ws://[::2]', 'ws://localhost@example.org', 'http://127.0.0.1', 'wss://localhost',
    'ws://localhost/ws?token=x'])('rejects %s before opening a socket', url => {
    expect(() => bridgeEndpoint(url, 'token')).toThrow();
  });

  it('registers, matches response ids, correlates command errors and rejects pending calls on close', async () => {
    vi.stubGlobal('WebSocket', Socket);
    const onClose = vi.fn();
    const client = new BridgeClient(({ command }) => command, onClose);
    const ready = client.connect('ws://127.0.0.1:88/ws', 'x');
    const socket = Socket.current;
    socket.onopen();
    const [register] = socket.frames;
    expect(register).toMatchObject({ method: 'workbench_register', params: {
      clientId: expect.any(String), capabilities: ['snapshot', 'drawings', 'replay', 'capture_chart', 'marks'],
    } });
    expect(client.isConnected()).toBe(false);
    socket.receive({ id: register!.id, ok: true, result: {} });
    await ready;
    expect(client.isConnected()).toBe(true);
    const one = client.rpc('get_bars', {});
    const two = client.rpc('inspect_as_of', {});
    socket.receive({ id: socket.frames[2]!.id, ok: true, result: 'second' });
    socket.receive({ id: socket.frames[1]!.id, ok: true, result: 'first' });
    expect(await Promise.all([one, two])).toEqual(['first', 'second']);
    for (const command of ['get_viewport_snapshot', 'unknown']) {
      socket.receive({ type: 'command', commandId: command, command, payload: {} });
    }
    await vi.waitFor(() => expect(socket.frames.length).toBe(5));
    expect(socket.frames[3]).toMatchObject({ type: 'command_result', ok: true, result: 'get_viewport_snapshot' });
    expect(socket.frames[4]).toMatchObject({ commandId: 'unknown', ok: false, error: { code: 'INVALID_PARAMS' } });
    const pending = client.rpc('get_indicators', {});
    socket.onclose();
    await expect(pending).rejects.toMatchObject({ code: 'WORKBENCH_DISCONNECTED' });
    expect(onClose).toHaveBeenCalledOnce();
  });
});

it('uses deterministic offline snapshots and loads studies only by bridge snapshot version', async () => {
  const snapshot = await localFixture(market, '1h', 15);
  BarSnapshotSchema.parse(snapshot);
  expect(drawingKey(snapshot.meta)).toBe('janus:drawings:v1:binance:perp:BTCUSDT:1h');
  const req = { market, timeframe: '1h', limit: 15, indicators: [{ kind: 'ema' }] } as const;
  const rpc = vi.fn().mockResolvedValueOnce(snapshot).mockResolvedValueOnce({ meta: snapshot.meta, series: [] });
  const client = new BridgeClient(() => {}, () => {});
  client.rpc = rpc;
  const input = { ...req, indicators: [...req.indicators] };
  expect((await fetchMarket(client, input)).snapshot).toEqual(snapshot);
  expect(rpc).not.toHaveBeenCalled();
  client.isConnected = () => true;
  await fetchMarket(client, input);
  expect(rpc).toHaveBeenLastCalledWith('get_indicators', {
    snapshotVersion: snapshot.meta.snapshotVersion, indicators: input.indicators,
  });
  const asOfMs = snapshot.meta.generatedAtMs;
  rpc.mockResolvedValueOnce({ snapshot: { ...snapshot, meta: { ...snapshot.meta, asOfMs } }, indicators: [] });
  await fetchMarket(client, { ...input, asOfMs });
  expect(rpc).toHaveBeenLastCalledWith('inspect_as_of', { ...input, asOfMs });
});

it('handles all seven commands, isolates owner data and returns schema-valid readbacks', async () => {
  const snapshot = await localFixture(market, '1h', 10);
  const { snapshotVersion, fromMs, toMs } = snapshot.meta;
  const replay = { active: false, asOfMs: null, playing: false, speed: 1, snapshotVersion };
  const store = new DrawingSidecarStore();
  let lines: PriceLineOverlay[] = [];
  let marks: EventMarkOverlay[] = [];
  const capture = vi.fn(async () => 'data:image/png;base64,AA==');
  vi.stubGlobal('Image', class {
    naturalWidth = 800;
    naturalHeight = 600;
    async decode() {}
  });
  const adapter = {
    getCurrentSnapshot: () => snapshot, getReplayState: () => replay,
    getDisplayedBars: () => snapshot.bars, getDrawings: () => store.visibleForReplay(null),
    getDefaultOwnerPrivate: () => true, captureImage: capture,
    addDrawing: store.add.bind(store), updateDrawingAs: store.update.bind(store), removeDrawingAs: store.remove.bind(store),
    getMarks: () => marks, getDisplayedMarks: () => marks, getPriceLines: () => lines,
    setMarks: (value: EventMarkOverlay[]) => { marks = value; },
    setPriceLines: (value: PriceLineOverlay[]) => { lines = value; },
    getViewportSnapshot: () => ({
      market, timeframe: '1h', snapshotVersion, replay, indicators: [], drawings: store.visibleForReplay(null),
      visibleFromMs: fromMs, visibleToMs: toMs, priceMin: 1, priceMax: 2,
    }),
  } as unknown as TradeCanvasAdapter;
  const apply = vi.fn();
  const handle = createCommandHandler(adapter, apply);
  const call = (command: BridgeCommandName, payload: unknown) => handle({
    command, payload, commandId: 'test', type: 'command',
  });
  await expect(call('apply_market_snapshot', { snapshot, indicators: [], replay })).resolves.toMatchObject({
    snapshotVersion, barCount: 10,
  });
  expect(apply).toHaveBeenCalledOnce();
  const input = { kind: 'text', anchors: [{ timeMs: fromMs, price: 5 }], text: '<script>' } as const;
  const id = addOwnerDrawing(adapter, { ...input, anchors: [...input.anchors] });
  const denied = { code: 'PRIVACY_VIOLATION', statusCode: 403 };
  await expect(call('update_drawing', { id, patch: { text: '!' } })).rejects.toMatchObject(denied);
  await expect(call('remove_drawing', { id, caller: 'owner' })).rejects.toMatchObject(denied);
  await expect(call('draw', { ...input, id: 'x' })).resolves.toMatchObject({
    meta: { author: 'mcp', private: false, untrustedText: true },
  });
  await expect(call('draw', {
    id: 'agent-ir',
    kind: 'trend_line',
    anchors: [{ timeMs: fromMs, price: 5 }, { timeMs: toMs, price: 6 }],
    style: { color: '#3b82f6', lineWidth: 2, lineStyle: 'solid' },
    text: 'Agent thesis',
    visible: true,
    locked: false,
    meta: { author: 'agent', private: false, untrustedText: true, createdAtMs: fromMs, updatedAtMs: fromMs, tag: 'smc' },
  })).resolves.toMatchObject({
    id: 'agent-ir',
    meta: { author: 'agent', private: false, untrustedText: true, tag: 'smc' },
  });
  await expect(call('draw', {
    id: 'spoof-owner',
    kind: 'text',
    anchors: [{ timeMs: fromMs, price: 5 }],
    style: { color: '#fff', lineWidth: 1, lineStyle: 'solid' },
    visible: true,
    locked: false,
    meta: { author: 'owner', private: false, untrustedText: false, createdAtMs: fromMs, updatedAtMs: fromMs },
  })).rejects.toMatchObject(denied);
  await expect(call('remove_drawing', { id: 'agent-ir' })).resolves.toEqual({ id: 'agent-ir', removed: true });
  await expect(call('update_drawing', { id: 'x', patch: { text: 'public' } })).resolves.toMatchObject({
    id: 'x', drawing: { text: 'public' },
  });
  const mark = { id: 'a', timeMs: toMs, title: '<b>', label: 'X', kind: 'event', group: 'M', untrustedText: true };
  await call('set_marks', { marks: [mark], priceLines: [{ id: 'p', price: 10, label: 'P', role: 'entry', untrustedText: true }] });
  await expect(call('set_marks', { marks: [mark, { ...mark, id: 'b' }], replace: false }))
    .resolves.toEqual({ markCount: 2, priceLineCount: 1 });
  const result = ViewportSnapshotResponseSchema.parse(await call('get_viewport_snapshot', { includeBars: false }));
  expect(result.bars).toBeUndefined();
  expect(result.viewport.drawings.map(d => d.id)).toEqual(['x']);
  expect(result.marks).toHaveLength(2);
  expect(CaptureChartResponseSchema.parse(await call('capture_chart', {})).snapshotVersion).toBe(snapshotVersion);
  expect(capture).toHaveBeenCalledWith('png', 2, true);
  await expect(call('remove_drawing', { id: 'x' })).resolves.toEqual({ id: 'x', removed: true });
  expect(store.get(id)?.meta.private).toBe(true);
});

async function pair(client: BridgeClient) {
  vi.stubGlobal('WebSocket', Socket);
  const ready = client.connect('ws://127.0.0.1:8080', 'test');
  const socket = Socket.current;
  socket.onopen();
  socket.receive({ id: socket.frames[0]!.id, ok: true, result: {} });
  await ready;
  return socket;
}

describe('bridge push frames', () => {
  it('routes validated pushes by id before acknowledgement and stops on unsubscribe or disconnect', async () => {
    const client = new BridgeClient(vi.fn(), vi.fn());
    const socket = await pair(client);
    const bars = vi.fn();
    const quotes = vi.fn();
    const request = { market, timeframe: '1h', limit: 20 } as const;
    const stopBars = client.subscribeBars(request, bars);
    const stopQuotes = client.subscribeQuotes({ markets: [market] }, quotes);
    const [barCall, quoteCall] = socket.frames.slice(1) as { method: string; params: { subscriptionId: string } }[];
    expect(barCall).toMatchObject({ method: 'subscribe_bars', params: request });
    expect(quoteCall).toMatchObject({ method: 'subscribe_quotes', params: { markets: [market] } });
    const barId = barCall!.params.subscriptionId;
    const quoteId = quoteCall!.params.subscriptionId;
    const snapshot = await localFixture(market, '1h', 20);
    const event = { type: 'live_bar', market, timeframe: '1h', meta: snapshot.meta, bar: snapshot.bars.at(-1) };
    const frame = { type: 'stream_event', subscriptionId: barId, event };
    const quote = { marketId: formatMarketId(market), market, last: 12, timeMs: 100 };
    const batch = { type: 'quote_event', subscriptionId: quoteId, quotes: [quote] };
    socket.receive({ ...frame, subscriptionId: quoteId });
    socket.receive({ ...frame, event: { ...event, bar: null } });
    socket.receive({ ...frame, event: { ...event, timeframe: '4h' } });
    socket.receive({ ...batch, quotes: [{ ...quote, last: 'bad' }] });
    socket.receive({ ...batch, subscriptionId: barId });
    expect(bars).not.toHaveBeenCalled();
    expect(quotes).not.toHaveBeenCalled();
    const status = { type: 'stream_status', market, timeframe: '1h', state: 'reconnecting' };
    socket.receive({ ...frame, event: status });
    socket.receive(frame);
    socket.receive(batch);
    expect(bars.mock.calls).toEqual([[status], [event]]);
    expect(quotes).toHaveBeenCalledWith([quote]);
    stopBars();
    stopQuotes();
    stopBars();
    socket.receive(frame);
    socket.receive(batch);
    expect(bars).toHaveBeenCalledTimes(2);
    expect(quotes).toHaveBeenCalledOnce();
    expect(socket.frames.slice(3)).toMatchObject([
      { method: 'unsubscribe_bars', params: { subscriptionId: barId } },
      { method: 'unsubscribe_quotes', params: { subscriptionId: quoteId } },
    ]);
    client.subscribeBars({ ...request, subscriptionId: barId }, bars);
    client.subscribeQuotes({ markets: [market], subscriptionId: quoteId }, quotes);
    client.disconnect();
    const next = await pair(client);
    next.receive(frame);
    next.receive(batch);
    expect(bars).toHaveBeenCalledTimes(2);
    expect(quotes).toHaveBeenCalledOnce();
    client.disconnect();
  });

  it('reports rejected bar subscriptions once and ignores late frames', async () => {
    const client = new BridgeClient(vi.fn(), vi.fn());
    const socket = await pair(client);
    const onEvent = vi.fn();
    client.subscribeBars({ market, timeframe: '1h', limit: 10, subscriptionId: 'one' }, onEvent);
    socket.receive({ id: socket.frames[1]!.id, ok: false, error: { code: 'UPSTREAM_ERROR' } });
    await Promise.resolve();
    socket.receive({ type: 'stream_event', subscriptionId: 'one',
      event: { type: 'stream_status', state: 'connected', market, timeframe: '1h' } });
    expect(onEvent.mock.calls).toEqual([[{ type: 'stream_status', state: 'error', market, timeframe: '1h' }]]);
    client.disconnect();
  });
});

describe('watchlists and analysis', () => {
  it('rewinds exactly the requested number of bars even with inclusive close timestamps', async () => {
    const snapshot = await localFixture(market, '1h', 32);
    const expected = snapshot.bars[19]!.closeMs;
    for (const bar of snapshot.bars) bar.closeMs--;
    expect(rewindCutoff(snapshot, 12, null)).toBe(expected);
    expect(rewindCutoff(snapshot, 12, expected)).toBe(snapshot.bars[7]!.closeMs + 1);
    expect(rewindCutoff(snapshot, 50, null)).toBeNull();
  });

  it('resolves all four curated lists offline without inventing server analysis', async () => {
    const client = new BridgeClient(vi.fn(), vi.fn());
    client.rpc = vi.fn();
    expect(CURATED_WATCHLISTS.map(list => list.name)).toEqual(['Binance 现货', 'Binance 永续', 'OKX 现货', 'OKX 永续']);
    const ids = CURATED_OFFLINE_SYMBOLS.map(info => info.symbol);
    expect(CURATED_WATCHLISTS.flatMap(list => list.symbols)).toEqual(ids);
    for (const id of ids) expect(formatMarketId(parseMarketId(id))).toBe(id);
    expect((await searchSymbolsBridge(client, 'btc')).map(e => e.marketId)).toEqual([
      'BINANCE:BTCUSDT', 'BINANCE_PERP:BTCUSDT', 'OKX:BTC-USDT', 'OKX_PERP:BTC-USDT-SWAP',
    ]);
    expect(await searchSymbolsBridge(client, 'not-listed')).toEqual([]);
    expect(await fetchMarketAnalysis(client, 'a'.repeat(64))).toBeNull();
    expect(client.rpc).not.toHaveBeenCalled();
  });

  it('requests catalog and versioned analysis only from the connected bridge', async () => {
    const client = new BridgeClient(vi.fn(), vi.fn());
    const { meta } = await localFixture(market, '5m', 4);
    const entry = { marketId: formatMarketId(market), market, description: 'BTC', exchange: 'Binance' };
    const rpc = vi.fn().mockResolvedValueOnce([entry]).mockResolvedValueOnce({ meta, candlePatterns: [] })
      .mockResolvedValueOnce({ meta });
    client.rpc = rpc;
    client.isConnected = () => true;
    const feed = createFeedBridge(client, () => null);
    expect(await feed.searchSymbols!('btc')).toMatchObject([
      { symbol: entry.marketId, description: 'BTC', exchange: 'Binance', type: 'crypto' },
    ]);
    expect(rpc).toHaveBeenCalledWith('search_symbols', { query: 'btc' });
    expect(await fetchMarketAnalysis(client, meta.snapshotVersion)).toEqual({ meta, candlePatterns: [] });
    expect(rpc).toHaveBeenLastCalledWith('get_market_analysis', { snapshotVersion: meta.snapshotVersion });
    await expect(fetchMarketAnalysis(client, 'b'.repeat(64))).rejects.toThrow('version mismatch');
  });

  it('rejects a historical gap revealing its fill after the replay cutoff', async () => {
    const client = new BridgeClient(vi.fn(), vi.fn());
    const { meta, bars } = await localFixture(market, '5m', 4);
    const gap = {
      index: 0, openMs: bars[0]!.openMs, formedIndex: 1, formedOpenMs: bars[1]!.openMs,
      direction: 'up', top: 20, bottom: 10, filledAtIndex: 3, filledAtOpenMs: bars[3]!.openMs, open: false,
    };
    client.isConnected = () => true;
    client.rpc = vi.fn().mockResolvedValue({
      meta: { ...meta, asOfMs: bars[2]!.closeMs }, fairValueGaps: [gap],
    });
    await expect(fetchMarketAnalysis(client, meta.snapshotVersion)).rejects.toThrow('replay cutoff');
  });

  it('keeps replay snapshots, secondary history, subscriptions and quotes behind the same cutoff', async () => {
    const client = new BridgeClient(vi.fn(), vi.fn());
    const snapshot = await localFixture(market, '1h', 4);
    const asOfMs = snapshot.bars[1]!.closeMs;
    const { snapshot: replay } = await fetchMarket(client, { market, timeframe: '1h', limit: 4, asOfMs });
    expect(replay.meta.asOfMs).toBe(asOfMs);
    expect(replay.meta.snapshotVersion).not.toBe(snapshot.meta.snapshotVersion);
    expect(replay.bars).toEqual(snapshot.bars.slice(0, 2));
    let cutoff: number | null = null;
    const feed = createFeedBridge(client, () => cutoff);
    const onBar = vi.fn();
    const onQuotes = vi.fn();
    const onStatus = vi.fn();
    const bars = vi.spyOn(client, 'subscribeBars').mockReturnValue(vi.fn());
    const quotes = vi.spyOn(client, 'subscribeQuotes').mockReturnValue(vi.fn());
    const rpc = vi.fn().mockResolvedValue(snapshot);
    client.rpc = rpc;
    client.isConnected = () => true;
    feed.subscribeBars!({ market, timeframe: '1h' }, onBar, onStatus);
    feed.subscribeQuotes!(['INVALID:x', formatMarketId(market)], onQuotes);
    expect(quotes.mock.calls[0]![0]).toEqual({ markets: [market] });
    const tick = { type: 'live_bar' as const, market, timeframe: '1h' as const, meta: snapshot.meta, bar: snapshot.bars[3]! };
    const quote = { market, marketId: formatMarketId(market), last: 42, timeMs: 55 };
    quotes.mock.calls[0]![1]([quote]);
    bars.mock.calls[0]![1](tick);
    bars.mock.calls[0]![1]({ type: 'stream_status', market, timeframe: '1h', state: 'connected' });
    expect(onQuotes).toHaveBeenCalledWith([{ symbol: formatMarketId(market), last: 42, time: 55 }]);
    expect(onBar).toHaveBeenCalledWith(tick.bar);
    expect(onStatus).toHaveBeenCalledWith('connected');
    cutoff = asOfMs;
    quotes.mock.calls[0]![1]([quote]);
    bars.mock.calls[0]![1](tick);
    expect(onQuotes).toHaveBeenCalledOnce();
    expect(onBar).toHaveBeenCalledOnce();
    const req = { market, timeframe: '1h', countBack: 10, before: asOfMs + 100 } as const;
    expect(await feed.getBars(req)).toEqual(replay.bars);
    expect(rpc).toHaveBeenCalledWith('get_bars', {
      market, timeframe: '1h', limit: 10, toMs: req.before - 1, asOfMs, includeUnclosed: false,
    });
  });
});
