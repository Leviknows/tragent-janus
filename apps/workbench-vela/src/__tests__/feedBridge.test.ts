import { afterEach, expect, it, vi } from 'vitest';
import { BridgeClient } from '../bridgeClient';
import { createFeedBridge } from '../feedBridge';
import { localFixture } from '../localFixture';
import { fetchMarket } from '../market';

const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' } as const;
const request = { market, timeframe: '1h', countBack: 3 } as const;

class Socket {
  static OPEN = 1;
  static current: Socket;
  readyState = Socket.OPEN;
  onopen!: () => void;
  onclose!: () => void;
  onmessage!: (frame: { data: string }) => void;
  frames: { id: string; method: string; params: unknown }[] = [];

  constructor() { Socket.current = this; }
  close() { this.readyState = 3; }
  send(data: string) { this.frames.push(JSON.parse(data)); }
  reply(result: unknown) {
    this.onmessage({ data: JSON.stringify({ id: this.frames.at(-1)!.id, ok: true, result }) });
  }
}

async function connect() {
  vi.stubGlobal('WebSocket', Socket);
  const bridge = new BridgeClient(vi.fn(), vi.fn());
  const ready = bridge.connect('ws://127.0.0.1:5181', 'test');
  const socket = Socket.current;
  socket.onopen();
  socket.reply({});
  await ready;
  expect(bridge.isConnected()).toBe(true);
  return { bridge, socket };
}

afterEach(() => vi.unstubAllGlobals());

it('passes the venue retry delay through to history readers', async () => {
  const { bridge, socket } = await connect();
  const pending = bridge.rpc('get_bars', request);
  socket.onmessage({ data: JSON.stringify({
    id: socket.frames.at(-1)!.id, ok: false,
    error: { code: 'RATE_LIMITED', message: 'Busy', details: { retryAfterMs: 1450 } },
  }) });
  await expect(pending).rejects.toMatchObject({ code: 'RATE_LIMITED', details: { retryAfterMs: 1450 } });
  bridge.disconnect();
});

it.each([
  ['primary history', { ...request, before: Date.UTC(2026, 11, 1) }],
  ['secondary chart', { ...request, market: { ...market, symbol: 'ETHUSDT' } }],
] as const)('never substitutes demo bars for %s after a live bridge closes', async (_, query) => {
  const { bridge, socket } = await connect();
  const feed = createFeedBridge(bridge, () => null);
  const pending = feed.getBars(query);
  socket.onclose();
  await expect(pending).rejects.toMatchObject({ code: 'WORKBENCH_DISCONNECTED' });
  expect(bridge.isConnected()).toBe(false);
  expect(await feed.getBars(query)).toHaveLength(0);
  expect(socket.frames.map(frame => frame.method)).toEqual(['workbench_register', 'get_bars']);
});

it('keeps the exclusive history cursor and replay close cutoff on connected reads', async () => {
  const { bridge, socket } = await connect();
  const snapshot = await localFixture(market, '1h', 3);
  const before = snapshot.bars[2]!.openMs;
  const asOfMs = snapshot.bars[0]!.closeMs;
  let cutoff: number | null = null;
  const feed = createFeedBridge(bridge, () => cutoff);
  const history = feed.getBars({ ...request, before });
  expect(socket.frames.at(-1)?.params).toEqual({ market, timeframe: '1h', limit: 3, toMs: before - 1 });
  socket.reply(snapshot);
  expect(await history).toEqual(snapshot.bars.slice(0, 2));

  cutoff = asOfMs;
  const replay = feed.getBars({ ...request, before });
  expect(socket.frames.at(-1)?.params).toMatchObject({ asOfMs, includeUnclosed: false, toMs: before - 1 });
  socket.reply(snapshot);
  expect(await replay).toEqual(snapshot.bars.slice(0, 1));
  bridge.disconnect();
});

it('rejects a market switch after disconnect instead of starting a demo', async () => {
  const { bridge } = await connect();
  bridge.disconnect();
  await expect(fetchMarket(bridge, { market, timeframe: '1h', limit: 3 }, false))
    .rejects.toMatchObject({ code: 'WORKBENCH_DISCONNECTED' });
});

it('still loads an explicit offline snapshot through the workbench', async () => {
  const bridge = new BridgeClient(vi.fn(), vi.fn());
  const result = await fetchMarket(bridge, { market, timeframe: '1h', limit: 3 }, true);
  expect(result.offline).toBe(true);
  expect(result.snapshot.bars).toHaveLength(3);
});
