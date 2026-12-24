import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMarketCore } from '@tragent-janus/market-core';
import {
  TIMEFRAME_MS,
  type BarSnapshot,
  type GetIndicatorsResponse,
  type InspectAsOfResponse,
} from '@tragent-janus/protocol';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createJanusMcpServer, createLoopbackBridge } from '../index.js';

const HOUR = TIMEFRAME_MS['1h'];
const BASE_MS = Date.UTC(2025, 0, 1, 0, 0, 0);
const TOTAL_BARS = 220;
// Inject a 2-bar gap missing indices 100 and 101 so gap parity is exercised across all transports.
const GAP_INDICES = new Set([100, 101]);

function makeBinanceDataset() {
  const rows: unknown[] = [];
  for (let i = 0; i < TOTAL_BARS; i++) {
    if (GAP_INDICES.has(i)) continue;
    const openMs = BASE_MS + i * HOUR;
    const closeMs = openMs + HOUR - 1;
    const base = 60_000 + i * 25 + Math.sin(i / 5) * 180;
    const open = Number(base.toFixed(2));
    const close = Number((base + Math.cos(i / 3) * 40).toFixed(2));
    const high = Number((Math.max(open, close) + 55).toFixed(2));
    const low = Number((Math.min(open, close) - 45).toFixed(2));
    const volume = Number((100 + (i % 17) * 20).toFixed(2));
    rows.push([openMs, String(open), String(high), String(low), String(close), String(volume), closeMs]);
  }
  return rows;
}

function makeOkxSwapDataset() {
  const rows: unknown[] = [];
  for (let i = 0; i < TOTAL_BARS; i++) {
    if (GAP_INDICES.has(i)) continue;
    const openMs = BASE_MS + i * HOUR;
    const base = 3_000 + i * 4 + Math.cos(i / 4) * 30;
    const open = Number(base.toFixed(2));
    const close = Number((base + Math.sin(i / 2) * 10).toFixed(2));
    const high = Number((Math.max(open, close) + 12).toFixed(2));
    const low = Number((Math.min(open, close) - 11).toFixed(2));
    const volume = Number((50 + (i % 11) * 15).toFixed(2));
    const confirm = i === TOTAL_BARS - 1 ? '0' : '1';
    rows.push([String(openMs), String(open), String(high), String(low), String(close), String(volume), '0', '0', confirm]);
  }
  // OKX returns newest-first.
  return rows.reverse();
}

const binanceRows = makeBinanceDataset();
const okxRows = makeOkxSwapDataset();
// Place current wall clock halfway through the final bar so the tail is unclosed.
const NOW_MS = BASE_MS + (TOTAL_BARS - 1) * HOUR + HOUR / 2;

function createOfflineFetch() {
  return vi.fn(async (input: string) => {
    const url = new URL(input);
    if (url.hostname === 'api.binance.com') {
      const endTime = url.searchParams.has('endTime') ? Number(url.searchParams.get('endTime')) : Infinity;
      const limit = Number(url.searchParams.get('limit') ?? 1000);
      const filtered = binanceRows.filter((row) => (row as number[])[0]! <= endTime);
      return Response.json(filtered.slice(-limit));
    }
    if (url.hostname === 'www.okx.com') {
      const after = url.searchParams.has('after') ? Number(url.searchParams.get('after')) : Infinity;
      const limit = Number(url.searchParams.get('limit') ?? 100);
      const filtered = okxRows.filter((row) => Number((row as string[])[0]) < after);
      return Response.json({ code: '0', data: filtered.slice(0, limit) });
    }
    return new Response('unexpected host', { status: 500 });
  });
}

async function wsRpc<T>(ws: WebSocket, id: number, method: string, params?: unknown): Promise<T> {
  const reply = once(ws, 'message');
  ws.send(JSON.stringify({ id, method, params }));
  const [raw] = await reply;
  const parsed = JSON.parse(raw.toString()) as { id: number; ok: boolean; result?: T; error?: unknown };
  expect(parsed.id).toBe(id);
  expect(parsed.ok).toBe(true);
  return parsed.result as T;
}

describe('M1 end-to-end closed loop (market-core + mcp-server)', () => {
  it('delivers identical snapshotVersion, bars, gaps, and canonical indicators across MCP, HTTP, and WS', async () => {
    const fetchImpl = createOfflineFetch();
    const marketCore = createMarketCore({ fetchImpl, now: () => NOW_MS });
    const server = createJanusMcpServer({ marketCore });
    const client = new Client({ name: 'janus-m1-e2e', version: '0.1.0' });
    const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
    const bridge = await createLoopbackBridge({ marketCore });
    const ws = new WebSocket(`${bridge.wsUrl}?token=${bridge.token}`);

    onTestFinished(async () => {
      ws.terminate();
      await Promise.all([client.close(), server.close(), bridge.close()]);
      await marketCore.close();
    });

    await Promise.all([
      server.connect(serverSide).then(() => client.connect(clientSide)),
      once(ws, 'open'),
    ]);

    const query = {
      market: { venue: 'binance' as const, marketType: 'spot' as const, symbol: 'BTCUSDT' },
      timeframe: '1h' as const,
      limit: 220,
    };

    // 1. get_bars parity across MCP, HTTP, WS
    const mcpBars = (await client.callTool({ name: 'get_bars', arguments: query }))
      .structuredContent as BarSnapshot;
    const httpBarsRes = await fetch(`${bridge.url}/api/v1/bars`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify(query),
    });
    expect(httpBarsRes.status).toBe(200);
    const httpBars = (await httpBarsRes.json()) as BarSnapshot;
    const wsBars = await wsRpc<BarSnapshot>(ws, 1, 'get_bars', query);

    expect(mcpBars.meta.snapshotVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(mcpBars.meta.hasUnclosedTail).toBe(true);
    expect(mcpBars.meta.gaps).toEqual([
      { fromMs: BASE_MS + 100 * HOUR, toMs: BASE_MS + 101 * HOUR, missingBars: 2 },
    ]);
    expect(httpBars).toEqual(mcpBars);
    expect(wsBars).toEqual(mcpBars);

    // 2. get_snapshot serves from immutable LRU cache without additional upstream calls
    const fetchCountAfterBars = fetchImpl.mock.calls.length;
    const version = mcpBars.meta.snapshotVersion;

    const mcpSnap = (await client.callTool({
      name: 'get_snapshot',
      arguments: { snapshotVersion: version },
    })).structuredContent as BarSnapshot;
    const httpSnapRes = await fetch(`${bridge.url}/api/v1/snapshots/${version}`, {
      headers: { 'X-Janus-Token': bridge.token },
    });
    expect(httpSnapRes.status).toBe(200);
    const httpSnap = (await httpSnapRes.json()) as BarSnapshot;
    const wsSnap = await wsRpc<BarSnapshot>(ws, 2, 'get_snapshot', { snapshotVersion: version });

    expect(mcpSnap).toEqual(mcpBars);
    expect(httpSnap).toEqual(mcpBars);
    expect(wsSnap).toEqual(mcpBars);
    expect(fetchImpl.mock.calls.length).toBe(fetchCountAfterBars);

    // 3. Same-version canonical indicators parity (MCP === HTTP)
    const indicatorReq = {
      snapshotVersion: version,
      indicators: [
        { kind: 'ema' },
        { kind: 'vegas' },
        { kind: 'rsi' },
        { kind: 'macd' },
        { kind: 'boll' },
        { kind: 'atr' },
        { kind: 'vwap' },
      ],
    };
    const mcpInd = (await client.callTool({
      name: 'get_indicators',
      arguments: indicatorReq,
    })).structuredContent as GetIndicatorsResponse;
    const httpIndRes = await fetch(`${bridge.url}/api/v1/indicators`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.token}`,
      },
      body: JSON.stringify(indicatorReq),
    });
    expect(httpIndRes.status).toBe(200);
    const httpInd = (await httpIndRes.json()) as GetIndicatorsResponse;

    expect(mcpInd.meta.snapshotVersion).toBe(version);
    expect(httpInd).toEqual(mcpInd);
    expect(mcpInd.series).toHaveLength(7);
    expect(mcpInd.series.every((s) => s.snapshotVersion === version && s.spec.source === 'canonical')).toBe(true);

    // 4. Hard anti-lookahead inspect_as_of mid-bar cutoff (OKX SWAP + Binance)
    const cutoffIndex = 180;
    const midBarAsOfMs = BASE_MS + cutoffIndex * HOUR + HOUR / 2;
    const inspectReq = {
      market: { venue: 'okx' as const, marketType: 'perp' as const, symbol: 'ETH-USDT' },
      timeframe: '1h' as const,
      asOfMs: midBarAsOfMs,
      limit: 200,
      indicators: [{ kind: 'ema', params: { period: 20 } }, { kind: 'rsi', params: { period: 14 } }],
    };

    const mcpInspect = (await client.callTool({
      name: 'inspect_as_of',
      arguments: inspectReq,
    })).structuredContent as InspectAsOfResponse;
    const wsInspect = await wsRpc<InspectAsOfResponse>(ws, 3, 'inspect_as_of', inspectReq);

    expect(wsInspect).toEqual(mcpInspect);
    expect(mcpInspect.snapshot.meta.hasUnclosedTail).toBe(false);
    expect(mcpInspect.snapshot.meta.asOfMs).toBe(midBarAsOfMs);
    expect(mcpInspect.snapshot.bars.at(-1)!.closeMs).toBeLessThanOrEqual(midBarAsOfMs);
    expect(mcpInspect.snapshot.bars.every((b) => b.closed)).toBe(true);
    // Bar 180 (openMs = BASE_MS + 180*HOUR, closeMs = BASE_MS + 181*HOUR > midBarAsOfMs) must be excluded.
    expect(mcpInspect.snapshot.bars.at(-1)!.openMs).toBe(BASE_MS + (cutoffIndex - 1) * HOUR);
    expect(mcpInspect.indicators).toHaveLength(2);
    expect(
      mcpInspect.indicators.every((s) => s.snapshotVersion === mcpInspect.snapshot.meta.snapshotVersion),
    ).toBe(true);
  });

  it('runs the built CLI with clean stdio MCP frames and a loopback bridge, then exits cleanly on SIGTERM', async () => {
    const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../dist/cli.js');
    if (!existsSync(cliPath)) {
      throw new Error(`Expected built CLI at ${cliPath}; run pnpm build before pnpm test`);
    }

    const child = spawn(process.execPath, [cliPath, '--bridge', '--bridge-port', '0'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, JANUS_BRIDGE_ALLOWED_ORIGINS: '' },
    });
    onTestFinished(() => { if (!child.killed) child.kill('SIGTERM'); });

    const stdoutLines: string[] = [];
    let stderrText = '';
    let stdoutBuf = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) stdoutLines.push(line);
      }
    });
    const bridgeReady = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for CLI bridge. stderr=${stderrText}`)), 8_000);
      child.stderr.on('data', (chunk: string) => {
        stderrText += chunk;
        const match = /Janus bridge (http:\/\/127\.0\.0\.1:\d+)/.exec(stderrText);
        if (match?.[1] && /Pairing token: \S+\n/.test(stderrText)) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`CLI exited early (${code}). stderr=${stderrText}`));
      });
    });

    const bridgeUrl = await bridgeReady;
    expect(stderrText).toContain('Pairing token:');
    expect(stderrText).toContain('Workbench URL: http://127.0.0.1:5179/?bridgeUrl=');

    const health = await fetch(`${bridgeUrl}/health`);
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as { ok: boolean; mode: string };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.mode).toBe('read-only');

    // Default allowed origins permit local workbench (5179) and still reject external origins.
    const evilHealth = await fetch(`${bridgeUrl}/health`, { headers: { Origin: 'https://evil.example' } });
    expect(evilHealth.status).toBe(403);
    const localHealth = await fetch(`${bridgeUrl}/health`, { headers: { Origin: 'http://127.0.0.1:5179' } });
    expect(localHealth.status).toBe(200);

    // Send MCP initialize + tools/list over stdio
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'janus-cli-smoke', version: '0.1.0' },
        },
      }) + '\n',
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n',
    );

    await vi.waitFor(() => expect(stdoutLines).toHaveLength(2), { timeout: 5_000 });
    const parsedFrames = stdoutLines.map((line) => JSON.parse(line) as { id?: number; result?: { tools?: { name: string }[] } });
    const toolsFrame = parsedFrames.find((f) => f.id === 2);
    expect(toolsFrame?.result?.tools?.map((t) => t.name)).toEqual([
      'get_bars',
      'get_snapshot',
      'get_indicators',
      'inspect_as_of',
      'get_market_analysis',
      'get_viewport_snapshot',
      'capture_chart',
      'get_chart_question',
      'reply_to_chart_question',
      'set_market',
      'draw',
      'update_drawing',
      'remove_drawing',
      'set_marks',
      'replay_to',
      'exit_replay',
    ]);

    // The stdio tool and the WebSocket must share the same hub in the built CLI.
    const token = /Pairing token: (\S+)/.exec(stderrText)?.[1];
    const ws = new WebSocket(bridgeUrl.replace('http:', 'ws:') + '/ws', { headers: { 'X-Janus-Token': token } });
    onTestFinished(() => ws.terminate());
    await once(ws, 'open');
    expect(await wsRpc(ws, 1, 'workbench_register', { clientId: 'cli-test' }))
      .toEqual({ registered: true, clientId: 'cli-test' });
    const command = once(ws, 'message');
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'set_marks', arguments: {} },
    }) + '\n');
    const [raw] = await command;
    const frame = JSON.parse(raw.toString());
    expect(frame).toMatchObject({ type: 'command', command: 'set_marks', payload: { replace: true } });
    const result = { priceLineCount: 0, markCount: 0 };
    ws.send(JSON.stringify({ type: 'command_result', commandId: frame.commandId, ok: true, result }));
    await vi.waitFor(() => expect(stdoutLines).toHaveLength(3));
    expect(JSON.parse(stdoutLines[2]!)).toMatchObject({ id: 3, result: { structuredContent: result } });

    const exitPromise = once(child, 'exit');
    child.kill('SIGTERM');
    const [code, signal] = await exitPromise;
    expect(code === 0 || signal === 'SIGTERM').toBe(true);
  });
});
