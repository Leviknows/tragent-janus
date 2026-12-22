import { afterEach, describe, expect, it, vi } from 'vitest';
import { DrawingSidecarStore, type TradeCanvasAdapter } from '@tragent-janus/adapter-tradecanvas';
import {
  BarSnapshotSchema, CaptureChartResponseSchema, ViewportSnapshotResponseSchema,
  type BridgeCommandName, type EventMarkOverlay, type PriceLineOverlay,
} from '@tragent-janus/protocol';
import { bridgeEndpoint, BridgeClient } from '../bridgeClient';
import { addOwnerDrawing, createCommandHandler } from '../commands';
import { localFixture } from '../localFixture';
import { drawingKey, fetchMarket } from '../market';

const market = { venue: 'binance', marketType: 'perp', symbol: 'BTCUSDT' } as const;
afterEach(() => vi.unstubAllGlobals());

describe('loopback bridge', () => {
  it.each(['127.0.0.1', 'localhost', '[::1]'])('pairs with %s on /ws and encodes tokens', host => {
    const url = new URL(bridgeEndpoint(`ws://${host}:4444`, 'a+#&'));
    expect(url.pathname).toBe('/ws');
    expect(url.hostname).toBe(host);
    expect(url.searchParams.get('token')).toBe('a+#&');
  });

  it.each(['ws://127.0.0.1.example.org', 'ws://example.org', 'ws://127.1', 'ws://2130706433',
    'ws://[::2]', 'ws://localhost@example.org', 'http://127.0.0.1', 'wss://localhost',
    'ws://localhost/ws?token=x'])('rejects %s before opening a socket', url => {
    expect(() => bridgeEndpoint(url, 'token')).toThrow();
  });

  it('registers, matches response ids, correlates command errors and rejects pending calls on close', async () => {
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
    vi.stubGlobal('WebSocket', Socket);
    const onClose = vi.fn();
    const client = new BridgeClient(({ command }) => command, onClose);
    const ready = client.connect('ws://localhost:88/ws', 'x');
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
