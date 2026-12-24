import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createMarketCore } from '@tragent-janus/market-core';
import {
  ApplyMarketSnapshotPayloadSchema,
  BridgeServerCommandSchema,
  DrawingIRSchema,
  TIMEFRAME_MS,
  type ApplyMarketSnapshotPayload,
  type BridgeCommandName,
  type BridgeServerCommand,
  type DrawingIR,
} from '@tragent-janus/protocol';
import { describe, expect, it, onTestFinished } from 'vitest';
import { WebSocket } from 'ws';
import { createJanusMcpServer, createLoopbackBridge, createWorkbenchHub } from '../index.js';

const minute = TIMEFRAME_MS['1m'];
const start = Date.UTC(2025, 0, 1);
const now = () => start + 19.5 * minute;
const query = {
  market: { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' },
  timeframe: '1m',
  limit: 8,
  indicators: [{ kind: 'ema', params: { period: 3 } }],
} as const;
const rows = Array.from({ length: 20 }, (_, i) => [
  start + i * minute, 100 + i, 103 + i, 99 + i, 102 + i, 500,
]);

async function fetchImpl(url: string) {
  const { searchParams } = new URL(url);
  const end = Number(searchParams.get('endTime') ?? Infinity);
  return Response.json(rows.filter(row => row[0]! <= end).slice(-Number(searchParams.get('limit'))));
}

async function setup(commandTimeoutMs?: number) {
  const marketCore = createMarketCore({ fetchImpl, now, maxSnapshots: 1 });
  const hub = createWorkbenchHub({ marketCore, now, commandTimeoutMs });
  const bridge = await createLoopbackBridge({ marketCore, workbenchHub: hub });
  const server = createJanusMcpServer({ marketCore, workbench: hub });
  const client = new Client({ name: 'janus-m2-test', version: '0.1.0' });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  onTestFinished(async () => {
    await Promise.all([client.close(), server.close(), bridge.close()]);
    await marketCore.close();
  });
  await server.connect(serverSide);
  await client.connect(clientSide);

  async function connect(clientId = 'test-workbench', capabilities: string[] = []) {
    const ws = new WebSocket(bridge.wsUrl, { headers: { 'X-Janus-Token': bridge.token } });
    onTestFinished(() => ws.terminate());
    await once(ws, 'open');
    const registered = once(ws, 'message');
    ws.send(JSON.stringify({ id: 1, method: 'workbench_register', params: { clientId, capabilities } }));
    const [raw] = await registered;
    expect(JSON.parse(raw.toString())).toEqual({ id: 1, ok: true, result: { registered: true, clientId } });
    return ws;
  }

  async function call(name: string, args: Record<string, unknown> = {}) {
    return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }));
  }
  return { marketCore, hub, bridge, connect, call };
}

async function nextCommand(ws: WebSocket, name: BridgeCommandName) {
  const [raw] = await once(ws, 'message');
  const frame = BridgeServerCommandSchema.parse(JSON.parse(raw.toString()));
  expect(frame.command).toBe(name);
  return frame;
}

function ack(ws: WebSocket, { commandId }: BridgeServerCommand, result: unknown) {
  ws.send(JSON.stringify({ type: 'command_result', commandId, ok: true, result }));
}

async function applySnapshot(ws: WebSocket) {
  const frame = await nextCommand(ws, 'apply_market_snapshot');
  const payload = ApplyMarketSnapshotPayloadSchema.parse(frame.payload);
  ack(ws, frame, { applied: true });
  return payload;
}

function view({ snapshot, indicators, replay }: ApplyMarketSnapshotPayload, drawings: DrawingIR[] = []) {
  const { snapshotVersion, market, timeframe, fromMs, toMs } = snapshot.meta;
  return {
    viewport: {
      snapshotVersion, market, timeframe, replay, indicators, drawings,
      visibleFromMs: fromMs, visibleToMs: toMs, priceMin: 90, priceMax: 130,
    },
    priceLines: [], marks: [],
  };
}

const sketch: DrawingIR = {
  id: 'sketch', kind: 'horizontal_line', anchors: [{ timeMs: start, price: 109 }],
  style: { color: 'green', lineWidth: 1, lineStyle: 'dotted' }, visible: true, locked: false,
  meta: { author: 'owner', private: false, untrustedText: true, createdAtMs: start, updatedAtMs: start },
};

function expectError(response: CallToolResult, code: string) {
  expect(response.isError).toBe(true);
  const [item] = response.content;
  if (item?.type !== 'text') throw new Error('Expected a JSON error');
  expect(JSON.parse(item.text)).toMatchObject({ error: { code } });
}

describe('M2 workbench over MCP and the loopback bridge', () => {
  it('rejects workbench calls before registration and after disconnecting with commands in flight', async () => {
    const { connect, call, hub } = await setup();
    expect(hub.isConnected()).toBe(false);
    const disconnected = {
      code: 'WORKBENCH_DISCONNECTED', statusCode: 503,
      message: 'No workbench client is connected to the loopback bridge',
    };
    await expect(hub.getViewportSnapshot({ includeBars: true })).rejects.toMatchObject(disconnected);
    expectError(await call('set_market', query), disconnected.code);
    const ws = await connect();
    const read = call('get_viewport_snapshot');
    const first = await nextCommand(ws, 'get_viewport_snapshot');
    const capture = call('capture_chart');
    const second = await nextCommand(ws, 'capture_chart');
    expect(first.commandId).not.toBe(second.commandId);
    ws.close();
    for (const result of await Promise.all([read, capture])) expectError(result, disconnected.code);
    expect(hub.isConnected()).toBe(false);
    await expect(hub.exitReplay({})).rejects.toMatchObject(disconnected);
  });

  it('times out a hung command and ignores late or malformed command results', async () => {
    const { connect, call, hub } = await setup(50);
    const ws = await connect();
    const pending = call('capture_chart');
    const { commandId } = await nextCommand(ws, 'capture_chart');
    expect(hub.handleCommandResult({ type: 'command_result', commandId })).toBe(false);
    const result = await pending;
    expectError(result, 'UPSTREAM_ERROR');
    expect(JSON.stringify(result.content)).toContain('capture_chart timed out');
    expect(hub.handleCommandResult({ type: 'command_result', commandId, ok: true, result: {} })).toBe(false);
    expect(hub.isConnected()).toBe(true);
  });

  it('isolates pending commands, replies and close events across reconnects with the same ID', async () => {
    const { connect, call, hub } = await setup();
    const old = await connect();
    const first = call('set_marks');
    await nextCommand(old, 'set_marks');
    const detached = once(old, 'message');
    const current = await connect();
    expect(JSON.parse(String((await detached)[0]))).toEqual({ type: 'workbench_detached' });
    expectError(await first, 'WORKBENCH_DISCONNECTED');
    const second = call('set_marks');
    const frame = await nextCommand(current, 'set_marks');
    ack(old, frame, { priceLineCount: 99, markCount: 99 });
    const closed = once(old, 'close');
    old.close();
    await closed;
    const counts = { priceLineCount: 0, markCount: 0 };
    ack(current, frame, counts);
    expect((await second).structuredContent).toEqual(counts);
    expect(hub.isConnected()).toBe(true);
  });

  it('applies canonical bars and indicators and prefers cached bars over workbench data', async () => {
    const { connect, call } = await setup();
    const ws = await connect();
    const pending = call('set_market', query);
    const payload = await applySnapshot(ws);
    const { snapshot, indicators, replay } = payload;
    const { snapshotVersion } = snapshot.meta;
    expect((await pending).structuredContent).toEqual({
      market: query.market, timeframe: query.timeframe, barCount: query.limit, snapshotVersion,
    });
    expect(snapshot.meta.hasUnclosedTail).toBe(true);
    expect(replay).toEqual({ active: false, asOfMs: null, playing: false, speed: 1, snapshotVersion });
    expect((await call('get_snapshot', { snapshotVersion })).structuredContent).toEqual(snapshot);
    expect(indicators).toHaveLength(1);
    expect(indicators[0]?.spec.source).toBe('canonical');
    expect(indicators).toEqual((await call('get_indicators', {
      snapshotVersion, indicators: query.indicators,
    })).structuredContent?.series);

    const read = call('get_viewport_snapshot');
    const frame = await nextCommand(ws, 'get_viewport_snapshot');
    expect(frame.payload).toEqual({ includeBars: true });
    const current = view(payload);
    ack(ws, frame, { ...current, bars: [] });
    expect((await read).structuredContent).toEqual({ ...current, bars: snapshot.bars });
  });

  it('uses only validated workbench bars when the active snapshot was evicted', async () => {
    const { connect, call, marketCore } = await setup();
    const ws = await connect();
    const set = call('set_market', query);
    const live = await applySnapshot(ws);
    await set;
    await call('get_bars', { ...query, limit: 1 });
    expect(await marketCore.getSnapshot(live.snapshot.meta.snapshotVersion)).toBeNull();
    const read = call('get_viewport_snapshot');
    const response = { ...view(live), bars: live.snapshot.bars };
    ack(ws, await nextCommand(ws, 'get_viewport_snapshot'), response);
    expect((await read).structuredContent).toEqual(response);
    const invalid = call('get_viewport_snapshot');
    ack(ws, await nextCommand(ws, 'get_viewport_snapshot'), { ...response, bars: [{ open: 10 }] });
    expectError(await invalid, 'INVALID_PARAMS');
  });

  it('rejects live bars sent in place of evicted replay bars', async () => {
    const { connect, call } = await setup();
    const ws = await connect();
    const set = call('set_market', query);
    const live = await applySnapshot(ws);
    await set;
    const rewind = call('replay_to', { asOfMs: start + 8.5 * minute });
    const historical = await applySnapshot(ws);
    await rewind;
    await call('get_bars', query);
    const read = call('get_viewport_snapshot');
    ack(ws, await nextCommand(ws, 'get_viewport_snapshot'), { ...view(historical), bars: live.snapshot.bars });
    expectError(await read, 'UPSTREAM_ERROR');
  });

  it('preserves the last acknowledged state and the error details of a rejected replay', async () => {
    const { connect, call, hub } = await setup();
    const ws = await connect();
    const set = call('set_market', query);
    const live = await applySnapshot(ws);
    await set;
    const pending = hub.replayTo({ asOfMs: start + 5 * minute, limit: 2, indicators: [] });
    const frame = await nextCommand(ws, 'apply_market_snapshot');
    expect(frame.payload).toMatchObject({ snapshot: { meta: { barCount: 2 } }, indicators: [] });
    const error = { code: 'RATE_LIMITED', message: 'Busy', details: { retryMs: 100 } };
    ws.send(JSON.stringify({ type: 'command_result', commandId: frame.commandId, ok: false, error }));
    await expect(pending).rejects.toMatchObject({ ...error, statusCode: 429 });
    const exit = call('exit_replay');
    expect(await applySnapshot(ws)).toEqual(live);
    expect((await exit).isError).toBeFalsy();
  });

  it('rewinds at a mid-bar boundary, hides future drawings and restores live indicators', async () => {
    const { connect, call } = await setup();
    const ws = await connect();
    const set = call('set_market', query);
    const live = await applySnapshot(ws);
    await set;
    const asOfMs = start + 12.5 * minute;
    const rewind = call('replay_to', { asOfMs });
    const historical = await applySnapshot(ws);
    const { snapshot, indicators, replay } = historical;
    const { snapshotVersion } = snapshot.meta;
    expect(snapshotVersion).not.toBe(live.snapshot.meta.snapshotVersion);
    expect(replay).toEqual({ active: true, asOfMs, playing: false, speed: 1, snapshotVersion });
    expect((await rewind).structuredContent).toEqual({ snapshotVersion, replay, barCount: query.limit });
    expect(snapshot.meta).toMatchObject({ asOfMs, hasUnclosedTail: false });
    expect(snapshot.bars.every(bar => bar.closed && bar.closeMs <= asOfMs)).toBe(true);
    expect(snapshot.bars.at(-1)?.openMs).toBe(start + 11 * minute);
    expect(indicators).toHaveLength(1);
    expect(indicators[0]?.snapshotVersion).toBe(snapshotVersion);
    expect(indicators[0]?.points.at(-1)?.openMs).toBe(start + 11 * minute);
    expect((await call('inspect_as_of', { ...query, asOfMs })).structuredContent)
      .toEqual({ snapshot, indicators });

    const read = call('get_viewport_snapshot', { includeBars: false });
    const frame = await nextCommand(ws, 'get_viewport_snapshot');
    expect(frame.payload).toEqual({ includeBars: false });
    ack(ws, frame, {
      ...view(historical, [
        sketch,
        { ...sketch, id: 'future-anchor', anchors: [{ timeMs: asOfMs + 1, price: 102 }] },
        { ...sketch, id: 'future-meta', meta: { ...sketch.meta, asOfMs: asOfMs + 1 } },
      ]),
      bars: live.snapshot.bars,
    });
    expect((await read).structuredContent).toEqual(view(historical, [sketch]));

    const exit = call('exit_replay');
    const restored = await applySnapshot(ws);
    expect(restored).toEqual(live);
    expect((await exit).structuredContent).toEqual({
      snapshotVersion: live.snapshot.meta.snapshotVersion, replay: live.replay, barCount: query.limit,
    });
  });

  it.each(['replay_to', 'exit_replay'])('discovers the current market before %s on a fresh connection', async name => {
    const { connect, call } = await setup();
    const original = await connect();
    const set = call('set_market', query);
    const live = await applySnapshot(original);
    await set;
    const ws = await connect('another-chart');
    const asOfMs = start + 5.5 * minute;
    const pending = call(name, name === 'replay_to' ? { asOfMs } : {});
    const discover = await nextCommand(ws, 'get_viewport_snapshot');
    ack(ws, discover, view(live));
    const applied = await applySnapshot(ws);
    expect(applied.snapshot.meta.market).toEqual(query.market);
    expect(applied.snapshot.meta.timeframe).toBe(query.timeframe);
    expect(applied.indicators[0]?.spec).toEqual(live.indicators[0]?.spec);
    expect(applied.snapshot.bars).toHaveLength(name === 'replay_to' ? 5 : 20);
    expect((await pending).isError).toBeFalsy();
  });

  it('creates a replay-stamped drawing and round-trips updates and removal by ID', async () => {
    const { connect, call } = await setup();
    const ws = await connect();
    const set = call('set_market', query);
    await applySnapshot(ws);
    await set;
    const asOfMs = start + 10 * minute;
    const rewind = call('replay_to', { asOfMs });
    await applySnapshot(ws);
    await rewind;

    const draw = call('draw', {
      kind: 'text', anchors: sketch.anchors, text: 'Note', tag: 'review', style: { lineWidth: 3 },
    });
    const frame = await nextCommand(ws, 'draw');
    const drawing = DrawingIRSchema.parse(frame.payload);
    const { id } = drawing;
    expect(drawing).toEqual({
      id: expect.stringMatching(/^[a-f0-9-]{36}$/), kind: 'text', anchors: sketch.anchors, text: 'Note',
      visible: true, locked: false, style: { color: '#3b82f6', lineWidth: 3, lineStyle: 'solid' },
      meta: {
        author: 'mcp', private: false, untrustedText: true, createdAtMs: now(), updatedAtMs: now(),
        asOfMs, tag: 'review',
      },
    });
    ack(ws, frame, drawing);
    expect((await draw).structuredContent).toEqual(drawing);

    const patch = { text: 'Revised note' };
    const update = call('update_drawing', { id, patch });
    const updateFrame = await nextCommand(ws, 'update_drawing');
    expect(updateFrame.payload).toEqual({ id, patch, caller: 'mcp' });
    const updated = { id, drawing: { ...drawing, ...patch } };
    ack(ws, updateFrame, updated);
    expect((await update).structuredContent).toEqual(updated);

    const remove = call('remove_drawing', { id });
    const removeFrame = await nextCommand(ws, 'remove_drawing');
    expect(removeFrame.payload).toEqual({ id, caller: 'mcp' });
    ack(ws, removeFrame, { id, removed: true });
    expect((await remove).structuredContent).toEqual({ id, removed: true });
  });

  it('hides private owner sketches and propagates workbench denials for edits and removal', async () => {
    const { connect, call } = await setup();
    const ws = await connect();
    const set = call('set_market', query);
    const live = await applySnapshot(ws);
    await set;
    const id = 'private';
    const secret = { ...sketch, id, text: 'Hidden text', meta: { ...sketch.meta, private: true } };
    const read = call('get_viewport_snapshot');
    ack(ws, await nextCommand(ws, 'get_viewport_snapshot'), view(live, [secret, sketch]));
    const response = await read;
    expect(response.structuredContent?.viewport).toEqual(view(live, [sketch]).viewport);
    expect(JSON.stringify(response)).not.toContain('Hidden text');
    for (const name of ['update_drawing', 'remove_drawing'] as const) {
      const args = name === 'update_drawing' ? { id, patch: { locked: true } } : { id };
      const pending = call(name, args);
      const frame = await nextCommand(ws, name);
      expect(frame.payload).toEqual({ ...args, caller: 'mcp' });
      const error = { code: 'PRIVACY_VIOLATION', message: 'Owner-only sketch' };
      ws.send(JSON.stringify({ type: 'command_result', commandId: frame.commandId, ok: false, error }));
      expectError(await pending, error.code);
    }
  });

  it('rejects attempts to claim owner access or create private drawings before dispatch', async () => {
    const { connect, call } = await setup(100);
    const ws = await connect();
    const messages: unknown[] = [];
    ws.on('message', data => messages.push(data));
    const id = sketch.id;
    expectError(await call('draw', {
      kind: sketch.kind, anchors: sketch.anchors, author: 'owner',
    }), 'INVALID_PARAMS');
    for (const meta of [{ private: true }, { author: 'owner' }]) {
      expectError(await call('update_drawing', { id, patch: { meta } }), 'INVALID_PARAMS');
    }
    expectError(await call('update_drawing', { id, patch: {}, caller: 'owner' }), 'INVALID_PARAMS');
    expectError(await call('remove_drawing', { id, caller: 'owner' }), 'INVALID_PARAMS');
    expect(messages).toEqual([]);
  });

  it('does not expose a private drawing even if a workbench replies with it on success', async () => {
    const { connect, call } = await setup();
    const ws = await connect();
    const drawing = { ...sketch, meta: { ...sketch.meta, private: true }, text: 'Private sketch' };
    const { id, kind, anchors } = drawing;
    const draw = call('draw', { id, kind, anchors });
    ack(ws, await nextCommand(ws, 'draw'), drawing);
    const update = call('update_drawing', { id, patch: { locked: true } });
    ack(ws, await nextCommand(ws, 'update_drawing'), { id, drawing });
    for (const result of await Promise.all([draw, update])) {
      expectError(result, 'PRIVACY_VIOLATION');
      expect(JSON.stringify(result)).not.toContain(drawing.text);
    }
  });

  it('returns chart pixels in an MCP image block and keeps the text metadata small', async () => {
    const { connect, call } = await setup();
    const ws = await connect();
    const pending = call('capture_chart');
    const frame = await nextCommand(ws, 'capture_chart');
    expect(frame.payload).toEqual({ format: 'png', pixelRatio: 2 });
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const meta = { format: 'png', mimeType: 'image/png', snapshotVersion: 'a'.repeat(64), width: 1, height: 1 };
    const image = { ...meta, dataUrl: 'data:image/png;base64,' + data };
    ack(ws, frame, image);
    const response = await pending;
    expect(response.structuredContent).toEqual(image);
    expect(response.content).toEqual([
      { type: 'text', text: JSON.stringify(meta) },
      { type: 'image', data, mimeType: 'image/png' },
    ]);
    for (const dataUrl of ['data:image/png,invalid', 'data:image/webp;base64,' + data, 'data:image/png;base64,???']) {
      const invalid = call('capture_chart');
      ack(ws, await nextCommand(ws, 'capture_chart'), { ...meta, dataUrl });
      expectError(await invalid, 'UPSTREAM_ERROR');
    }
  });

  it('routes price lines and marks to the registered client without replying to the ACK', async () => {
    const { hub, bridge, connect, call } = await setup();
    expect(bridge.workbenchHub).toBe(hub);
    expectError(await call('set_marks'), 'WORKBENCH_DISCONNECTED');
    const ws = await connect();
    expect(hub.isConnected()).toBe(true);
    const overlays = {
      priceLines: [{ id: 'l', price: 109, label: 'Level', role: 'reference', untrustedText: true }],
      marks: [{
        id: 'm', timeMs: start, label: 'N', title: 'News', group: 'events', kind: 'news', untrustedText: true,
      }],
    };
    const pending = call('set_marks', overlays);
    const frame = await nextCommand(ws, 'set_marks');
    expect(frame.payload).toEqual({ ...overlays, replace: true });
    const counts = { priceLineCount: 1, markCount: 1 };
    const reply = once(ws, 'message');
    ack(ws, frame, counts);
    ws.send(JSON.stringify({ id: 2, method: 'ping' }));
    expect((await pending).structuredContent).toEqual(counts);
    const [raw] = await reply;
    expect(JSON.parse(raw.toString())).toEqual({ id: 2, ok: true, result: { pong: true } });
  });
});

describe('chart questions over MCP and the bridge', () => {
  const question = {
    questionId: 'a89e9fbc-975d-45fa-9a64-4ca61f080ca1', prompt: 'Explain this drawing',
    market: query.market, timeframe: query.timeframe, snapshotVersion: 'a'.repeat(64), asOfMs: null,
    visibleFromMs: 0, visibleToMs: start, recentBars: [], reference: sketch,
    screenshot: 'data:image/png;base64,AQID', pine: { source: 'indicator("My study")' },
  };
  it('delivers an explicit attachment as an image and passes back a draft, never execution instructions', async () => {
    const { connect, call } = await setup();
    const ws = await connect('vela', ['chart_questions']);
    const read = call('get_chart_question');
    ack(ws, await nextCommand(ws, 'get_chart_question'), { question });
    const res = await read;
    expect(res.structuredContent).toMatchObject({ question: { reference: sketch, pine: question.pine } });
    expect(JSON.stringify(res.structuredContent)).not.toContain('base64');
    expect(res.content[1]).toEqual({ type: 'image', data: 'AQID', mimeType: 'image/png' });
    const input = { questionId: question.questionId, message: 'Explanation', pineDraft: 'plot(close)' };
    expectError(await call('reply_to_chart_question', { ...input, run: true }), 'INVALID_PARAMS');
    expectError(await call('reply_to_chart_question', { ...input, pineDraft: 'x'.repeat(32001) }), 'INVALID_PARAMS');
    const answer = call('reply_to_chart_question', input);
    const frame = await nextCommand(ws, 'reply_to_chart_question');
    expect(frame.payload).toEqual(input);
    const receipt = { questionId: question.questionId, delivered: true };
    ack(ws, frame, receipt);
    expect((await answer).structuredContent).toEqual(receipt);
  });

  it('rejects private or future references and unsupported workbenches', async () => {
    const { connect, call } = await setup();
    await connect('legacy');
    expectError(await call('get_chart_question'), 'NOT_IMPLEMENTED_YET');
    const ws = await connect('vela', ['chart_questions']);
    for (const patch of [
      { reference: { ...sketch, meta: { ...sketch.meta, private: true }, text: 'secret drawing' } },
      { asOfMs: start - 1 },
    ]) {
      const read = call('get_chart_question');
      ack(ws, await nextCommand(ws, 'get_chart_question'), { question: { ...question, ...patch } });
      const result = await read;
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain('secret drawing');
    }
  });
});

describe('owner-scoped review tools', () => {
  const id = 'a89e9fbc-975d-45fa-9a64-4ca61f080ca1';
  const target = '1x1/c1/BINANCE:BTCUSDT/1m/live';
  const question = { questionId: id, prompt: 'review', target, expiresAt: now() + 60_000,
    market: query.market, timeframe: query.timeframe, snapshotVersion: 'a'.repeat(64),
    asOfMs: null, visibleFromMs: start, visibleToMs: now(), recentBars: [] };
  const blocked = 'PRIVACY_VIOLATION';
  it('requires an actual read and the correct turn and keeps the guard through reply and reconnect', async () => {
    const { connect, call } = await setup();
    const caps = ['chart_questions','review_guard'];
    const ws = await connect('vela', caps);
    const proposed = { kind: 'horizontal_line', anchors: sketch.anchors };
    expectError(await call('draw', { ...proposed, questionId: id }), blocked);
    const read = call('get_chart_question');
    ack(ws, await nextCommand(ws, 'get_chart_question'), { question });
    expect((await read).isError).toBeFalsy();
    for (const [tool, args] of [
      ['draw', proposed], ['set_marks', {}], ['remove_drawing', { id: 'x' }],
      ['update_drawing', { id: 'x', patch: { visible: false } }], ['exit_replay', {}],
      ['capture_chart', {}], ['set_market', query],
    ] as const) expectError(await call(tool, args), blocked);
    const staging = call('draw', { ...proposed, questionId: id });
    const frame = await nextCommand(ws, 'stage_review_drawing');
    expect(frame.payload).toEqual({ questionId: id, proposal: proposed });
    ack(ws, frame, { ...sketch, meta: { ...sketch.meta, author: 'agent' } });
    expect((await staging).isError).toBeFalsy();
    const answer = call('reply_to_chart_question', { questionId: id, message: 'Done', proposals: [proposed] });
    ack(ws, await nextCommand(ws, 'reply_to_chart_question'), { delivered: true, questionId: id });
    expect((await answer).isError).toBeFalsy();
    expectError(await call('draw', { ...proposed, questionId: id }), blocked);
    await connect('vela', caps);
    expectError(await call('draw', proposed), blocked);
    expectError(await call('draw', { ...proposed, questionId: id }), blocked);
  });
  it('keeps the guard through page replacement and lets only the latest workbench release it', async () => {
    const { connect, call, hub } = await setup();
    const caps = ['chart_questions','review_guard'];
    const old = await connect('one', caps);
    const read = call('get_chart_question');
    ack(old, await nextCommand(old, 'get_chart_question'), { question });
    await read;
    expect(hub.reviewLocked()).toBe(true);
    const notice = once(old, 'message');
    const active = await connect('two', caps);
    await notice;
    async function rpc(ws: WebSocket, method: string) {
      const reply = once(ws, 'message');
      ws.send(JSON.stringify({ id: 3, method, params:{} }));
      return JSON.parse(String((await reply)[0]));
    }
    expect((await rpc(old,'release_review')).ok).toBe(false);
    expect((await rpc(active,'review_status')).result).toBe(true);
    expect((await rpc(active,'release_review')).ok).toBe(true);
    expect(hub.reviewLocked()).toBe(false);
    expectError(await call('draw', { questionId:id, kind:'horizontal_line', anchors:sketch.anchors }), blocked);
    const count = call('set_marks',{});
    ack(active, await nextCommand(active, 'set_marks'), {priceLineCount:0,markCount:0});
    expect((await count).isError).toBeFalsy();
  });
  it('enforces the replay cutoff across live, analysis and cached reads, and discards a late result', async () => {
    const { connect, call, marketCore } = await setup();
    const ws = await connect('vela', ['review_guard']);
    const live = await marketCore.getBars({ ...query, asOfMs: null, includeUnclosed: true });
    const state = { target, asOfMs: start + 10 * minute, questionId: null, expiresAt: null, snapshotVersion: null };
    const history = await marketCore.getBars({ ...query, asOfMs: state.asOfMs, includeUnclosed: false });
    for (const [tool, args] of [
      ['get_bars', { ...query, snapshotVersion: history.meta.snapshotVersion }],
      ['inspect_as_of', { ...query, asOfMs: now(), snapshotVersion: history.meta.snapshotVersion }],
      ['get_bars', query], ['get_indicators', query], ['get_market_analysis', query],
      ['get_snapshot', { snapshotVersion: live.meta.snapshotVersion }],
      ['inspect_as_of', { ...query, asOfMs: now() }],
    ] as const) {
      const request = call(tool, args);
      ack(ws, await nextCommand(ws, 'get_review_state'), state);
      expectError(await request, blocked);
    }
    for (const changed of [false, true]) {
      const request = call('get_bars', { ...query, asOfMs: state.asOfMs, includeUnclosed: false });
      ack(ws, await nextCommand(ws, 'get_review_state'), state);
      ack(ws, await nextCommand(ws, 'get_review_state'), changed ? { ...state, target: 'different' } : state);
      if (changed) expectError(await request, blocked);
      else expect((await request).isError).toBeFalsy();
    }
  });
});
