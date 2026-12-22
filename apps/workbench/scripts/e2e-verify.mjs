import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { createMarketCore } from '../../../packages/market-core/dist/index.js';
import {
  createJanusMcpServer,
  createLoopbackBridge,
  createWorkbenchHub,
} from '../../../packages/mcp-server/dist/index.js';
import { Client } from '../../../packages/mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { InMemoryTransport } from '../../../packages/mcp-server/node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const outDir = path.join(appRoot, 'e2e-results');
const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const chromePath = process.env.CHROME_PATH || (fs.existsSync(macChrome) ? macChrome : undefined);

fs.mkdirSync(outDir, { recursive: true });

const HOUR = 3_600_000;
const BASE_MS = Date.UTC(2025, 0, 1, 0, 0, 0);
const TOTAL_BARS = 220;
const GAP_INDICES = new Set([100, 101]);
const NOW_MS = BASE_MS + (TOTAL_BARS - 1) * HOUR + HOUR / 2;

function makeBinanceRows() {
  const rows = [];
  let price = 60_000;
  for (let i = 0; i < TOTAL_BARS; i++) {
    const openMs = BASE_MS + i * HOUR;
    const closeMs = openMs + HOUR - 1;
    const delta = Math.sin(i / 6) * 140 + Math.cos(i / 3) * 90 + (i % 5 === 0 ? 120 : -35);
    const open = Number(price.toFixed(2));
    const close = Number((price + delta).toFixed(2));
    const high = Number((Math.max(open, close) + 85 + (i % 7) * 12).toFixed(2));
    const low = Number((Math.min(open, close) - 80 - (i % 5) * 14).toFixed(2));
    const volume = Number((120 + (i % 19) * 24).toFixed(2));
    price = close;
    if (GAP_INDICES.has(i)) continue;
    rows.push([openMs, String(open), String(high), String(low), String(close), String(volume), closeMs]);
  }
  return rows;
}

function makeOkxRows() {
  const rows = [];
  let price = 3_200;
  for (let i = 0; i < TOTAL_BARS; i++) {
    const openMs = BASE_MS + i * HOUR;
    const open = Number(price.toFixed(2));
    const close = Number((price + Math.sin(i / 4) * 18 + Math.cos(i / 2) * 7).toFixed(2));
    const high = Number((Math.max(open, close) + 14).toFixed(2));
    const low = Number((Math.min(open, close) - 13).toFixed(2));
    const volume = Number((60 + (i % 13) * 15).toFixed(2));
    const confirm = i === TOTAL_BARS - 1 ? '0' : '1';
    price = close;
    rows.push([String(openMs), String(open), String(high), String(low), String(close), String(volume), '0', '0', confirm]);
  }
  return rows.reverse();
}

const binanceRows = makeBinanceRows();
const okxRows = makeOkxRows();

const fetchImpl = async (input) => {
  const url = new URL(input);
  if (url.hostname === 'api.binance.com' && url.pathname === '/api/v3/ticker/24hr') {
    const symbol = url.searchParams.get('symbol') ?? 'BTCUSDT';
    const last = binanceRows.at(-1);
    return Response.json({
      symbol,
      lastPrice: last[4],
      openPrice: binanceRows[0][1],
      highPrice: last[2],
      lowPrice: last[3],
      volume: last[5],
      priceChange: '125.5',
      priceChangePercent: '0.21',
      closeTime: NOW_MS,
    });
  }
  if (url.hostname === 'fapi.binance.com' && url.pathname === '/fapi/v1/ticker/24hr') {
    const symbol = url.searchParams.get('symbol') ?? 'BTCUSDT';
    const last = binanceRows.at(-1);
    return Response.json({
      symbol,
      lastPrice: last[4],
      openPrice: binanceRows[0][1],
      highPrice: last[2],
      lowPrice: last[3],
      volume: last[5],
      priceChange: '130.0',
      priceChangePercent: '0.22',
      closeTime: NOW_MS,
    });
  }
  if (url.hostname === 'www.okx.com' && url.pathname === '/api/v5/market/ticker') {
    const instId = url.searchParams.get('instId') ?? 'BTC-USDT';
    const last = okxRows[0];
    return Response.json({
      code: '0',
      data: [{
        instId,
        last: last[4],
        open24h: okxRows.at(-1)[1],
        high24h: last[2],
        low24h: last[3],
        vol24h: last[5],
        ts: String(NOW_MS),
      }],
    });
  }
  if (url.hostname === 'api.binance.com') {
    const endTime = url.searchParams.has('endTime') ? Number(url.searchParams.get('endTime')) : Infinity;
    const limit = Number(url.searchParams.get('limit') ?? 1000);
    return Response.json(binanceRows.filter((row) => row[0] <= endTime).slice(-limit));
  }
  if (url.hostname === 'fapi.binance.com') {
    const endTime = url.searchParams.has('endTime') ? Number(url.searchParams.get('endTime')) : Infinity;
    const limit = Number(url.searchParams.get('limit') ?? 1000);
    return Response.json(binanceRows.filter((row) => row[0] <= endTime).slice(-limit));
  }
  if (url.hostname === 'www.okx.com') {
    const after = url.searchParams.has('after') ? Number(url.searchParams.get('after')) : Infinity;
    const limit = Number(url.searchParams.get('limit') ?? 100);
    return Response.json({
      code: '0',
      data: okxRows.filter((row) => Number(row[0]) < after).slice(0, limit),
    });
  }
  return new Response('unexpected host', { status: 500 });
};

class MockUpstreamSocket extends EventEmitter {
  readyState = 1;
  constructor(url) {
    super();
    this.url = url;
    mockSockets.push(this);
    queueMicrotask(() => this.emit('open'));
  }
  send() {}
  close() {
    this.readyState = 3;
    this.emit('close');
  }
  terminate() {
    this.close();
  }
  pushJson(payload) {
    this.emit('message', JSON.stringify(payload));
  }
}

const mockSockets = [];
const createWebSocket = (url) => new MockUpstreamSocket(url);

function parseToolError(res) {
  assert.equal(res.isError, true, `expected isError=true, got ${JSON.stringify(res)}`);
  const textItem = res.content.find((c) => c.type === 'text');
  assert.ok(textItem, 'expected text error content');
  return JSON.parse(textItem.text);
}

const marketCore = createMarketCore({
  fetchImpl,
  now: () => NOW_MS,
  createWebSocket,
  quotePollMs: 60_000,
  rateLimits: {
    binance: { capacity: 200, refillRate: 100 },
    okx: { capacity: 200, refillRate: 100 },
  },
});
const workbenchHub = createWorkbenchHub({ marketCore });
const server = createJanusMcpServer({ marketCore, workbench: workbenchHub });
const client = new Client({ name: 'janus-m2-e2e', version: '0.1.0' });
const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();

const vite = await createServer({
  root: appRoot,
  configFile: path.join(appRoot, 'vite.config.ts'),
  server: { host: '127.0.0.1', port: 0, strictPort: false },
});
await vite.listen();
const viteAddr = vite.httpServer?.address();
const vitePort = typeof viteAddr === 'object' && viteAddr ? viteAddr.port : 5179;
const viteOrigin = `http://127.0.0.1:${vitePort}`;

const bridge = await createLoopbackBridge({
  marketCore,
  workbenchHub,
  allowedOrigins: [viteOrigin],
});

await Promise.all([server.connect(serverSide).then(() => client.connect(clientSide))]);

const nonLoopbackRequests = [];
const pageErrors = [];
const consoleErrors = [];
let browser;

try {
  browser = await chromium.launch({
    ...(chromePath ? { executablePath: chromePath } : {}),
    headless: true,
    args: [
      '--use-gl=angle',
      '--use-angle=metal',
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--no-sandbox',
    ],
  });

  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();

  page.on('request', (req) => {
    const raw = req.url();
    if (raw.startsWith('data:') || raw.startsWith('blob:') || raw.startsWith('about:')) return;
    const u = new URL(raw);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) {
      nonLoopbackRequests.push(raw);
    }
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  // 1 & 2. Navigate with bridgeUrl & token, confirm connection + token stripped from URL
  const targetUrl = `${viteOrigin}/?bridgeUrl=${encodeURIComponent(bridge.wsUrl)}&token=${encodeURIComponent(bridge.token)}`;
  await page.goto(targetUrl, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => Boolean(window.__JANUS_WORKBENCH__?.isBridgeConnected()), {
    timeout: 15_000,
  });
  const locationAfterConnect = await page.evaluate(() => window.location.search);
  assert.equal(locationAfterConnect.includes('token='), false, 'token must be stripped from URL after connect');

  // 3. Zero visible trading UI controls
  const visibleTradingControls = await page.evaluate(() => {
    const sels = ['[data-role="trade"]', '[data-role="account"]', '[data-role="orderTicket"]', '[data-role="bracket"]'];
    const hits = [];
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0) {
          hits.push({ sel, width: rect.width, height: rect.height });
        }
      }
    }
    return hits;
  });
  assert.deepEqual(visibleTradingControls, [], 'expected zero visible trading UI controls');

  // 4. Right-side external AI/host dock slot exists
  const dockSlotPresent = await page.evaluate(() => Boolean(document.getElementById('janus-external-panel-mount')));
  assert.equal(dockSlotPresent, true, 'expected #janus-external-panel-mount to exist');

  // 5. MCP set_market -> same-source parity with Chrome UI & get_viewport_snapshot
  const setMarketRes = await client.callTool({
    name: 'set_market',
    arguments: {
      market: { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' },
      timeframe: '1h',
      limit: 220,
      indicators: [{ kind: 'vegas' }, { kind: 'rsi', params: { period: 14 } }],
    },
  });
  assert.ok(!setMarketRes.isError, `set_market failed: ${JSON.stringify(setMarketRes)}`);
  const setMarketData = setMarketRes.structuredContent;
  await page.waitForTimeout(250);

  const uiStateAfterSet = await page.evaluate(() => window.__JANUS_WORKBENCH__.getState());
  assert.equal(uiStateAfterSet.snapshotVersion, setMarketData.snapshotVersion);

  const vpRes = await client.callTool({
    name: 'get_viewport_snapshot',
    arguments: { includeBars: true },
  });
  assert.ok(!vpRes.isError, `get_viewport_snapshot failed: ${JSON.stringify(vpRes)}`);
  const vpData = vpRes.structuredContent;
  assert.equal(vpData.viewport.snapshotVersion, setMarketData.snapshotVersion);
  assert.deepEqual(vpData.bars, uiStateAfterSet.bars);
  assert.equal(vpData.viewport.indicators.length, 2);
  assert.deepEqual(
    vpData.viewport.indicators.map((s) => s.spec.kind).sort(),
    ['rsi', 'vegas'],
  );

  // Also cross-check against direct MCP get_bars
  const directBars = (await client.callTool({
    name: 'get_bars',
    arguments: {
      market: { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' },
      timeframe: '1h',
      limit: 220,
    },
  })).structuredContent;
  assert.equal(directBars.meta.snapshotVersion, setMarketData.snapshotVersion);
  assert.deepEqual(directBars.meta.gaps, [
    { fromMs: BASE_MS + 100 * HOUR, toMs: BASE_MS + 101 * HOUR, missingBars: 2 },
  ]);

  const refBars = vpData.bars;
  const b80 = refBars[80];
  const b90 = refBars[90];
  const b100 = refBars[100];
  const b190 = refBars[185];
  const b200 = refBars[195];
  const b205 = refBars[200];

  // 6. MCP draw with author='agent', tag='smc', untrusted XSS payload
  const drawAgentRes = await client.callTool({
    name: 'draw',
    arguments: {
      id: 'agent-xss-test',
      kind: 'trend_line',
      author: 'agent',
      tag: 'smc',
      text: 'Breakout <script>window.__xss=1</script>',
      anchors: [
        { timeMs: b80.openMs, price: b80.low },
        { timeMs: b100.openMs, price: b100.high },
      ],
    },
  });
  assert.ok(!drawAgentRes.isError, `draw agent failed: ${JSON.stringify(drawAgentRes)}`);
  const agentDrawing = drawAgentRes.structuredContent;
  assert.equal(agentDrawing.meta.author, 'agent');
  assert.equal(agentDrawing.meta.tag, 'smc');
  assert.equal(agentDrawing.meta.untrustedText, true);
  assert.equal(await page.evaluate(() => window.__xss), undefined, 'XSS payload must not execute');

  // 7. Owner private sketch isolation
  const privateId = await page.evaluate(
    ({ t, p }) =>
      window.__JANUS_WORKBENCH__.addOwnerDrawing({
        id: 'owner-private-sketch',
        kind: 'horizontal_line',
        anchors: [{ timeMs: t, price: p }],
        text: 'Owner secret thesis',
        private: true,
      }),
    { t: b90.openMs, p: b90.close },
  );
  assert.equal(privateId, 'owner-private-sketch');

  const vpWithPrivate = (await client.callTool({
    name: 'get_viewport_snapshot',
    arguments: { includeBars: false },
  })).structuredContent;
  assert.equal(
    vpWithPrivate.viewport.drawings.some((d) => d.id === privateId),
    false,
    'private owner sketch must never leak to MCP get_viewport_snapshot',
  );

  const privUpdateErr = parseToolError(
    await client.callTool({
      name: 'update_drawing',
      arguments: { id: privateId, patch: { text: 'hijack' } },
    }),
  );
  assert.equal(privUpdateErr.error.code, 'PRIVACY_VIOLATION');

  const privRemoveErr = parseToolError(
    await client.callTool({
      name: 'remove_drawing',
      arguments: { id: privateId },
    }),
  );
  assert.equal(privRemoveErr.error.code, 'PRIVACY_VIOLATION');

  // 8. MCP update_drawing + remove_drawing on public agent drawing
  const updateRes = await client.callTool({
    name: 'update_drawing',
    arguments: {
      id: 'agent-xss-test',
      patch: { style: { color: '#22c55e' }, text: 'Updated breakout' },
    },
  });
  assert.ok(!updateRes.isError, `update_drawing failed: ${JSON.stringify(updateRes)}`);
  assert.equal(updateRes.structuredContent.drawing.style.color, '#22c55e');
  assert.equal(updateRes.structuredContent.drawing.text, 'Updated breakout');

  const removeRes = await client.callTool({
    name: 'remove_drawing',
    arguments: { id: 'agent-xss-test' },
  });
  assert.ok(!removeRes.isError, `remove_drawing failed: ${JSON.stringify(removeRes)}`);
  assert.equal(removeRes.structuredContent.removed, true);

  // 9. Past + future drawings + external priceLines & marks + live screenshot
  assert.ok(
    !(await client.callTool({
      name: 'draw',
      arguments: {
        id: 'past-drawing',
        kind: 'trend_line',
        author: 'mcp',
        anchors: [
          { timeMs: b80.openMs, price: b80.low },
          { timeMs: b100.openMs, price: b100.high },
        ],
        style: { color: '#3b82f6', lineWidth: 2, lineStyle: 'solid' },
        text: 'Past support',
      },
    })).isError,
  );
  assert.ok(
    !(await client.callTool({
      name: 'draw',
      arguments: {
        id: 'future-drawing',
        kind: 'trend_line',
        author: 'agent',
        anchors: [
          { timeMs: b190.openMs, price: b190.low },
          { timeMs: b205.openMs, price: b205.high },
        ],
        style: { color: '#f59e0b', lineWidth: 2, lineStyle: 'dashed' },
        text: 'Future swing',
      },
    })).isError,
  );

  const midClose = refBars[refBars.length - 2].close;
  const setMarksRes = await client.callTool({
    name: 'set_marks',
    arguments: {
      replace: true,
      priceLines: [
        { id: 'pl-entry', price: midClose, label: '入场', role: 'entry', lineStyle: 'solid', untrustedText: false },
        { id: 'pl-sl', price: midClose - 450, label: '止损', role: 'stop_loss', lineStyle: 'dashed', untrustedText: false },
        { id: 'pl-tp', price: midClose + 650, label: '止盈', role: 'take_profit', lineStyle: 'dashed', untrustedText: false },
      ],
      marks: [
        { id: 'mk-past', timeMs: b90.openMs, label: 'S', title: 'Past signal', group: 'signals', kind: 'signal', untrustedText: true },
        { id: 'mk-future', timeMs: b200.openMs, label: 'F', title: 'Future event', group: 'events', kind: 'event', untrustedText: true },
      ],
    },
  });
  assert.ok(!setMarksRes.isError, `set_marks failed: ${JSON.stringify(setMarksRes)}`);
  assert.deepEqual(setMarksRes.structuredContent, { priceLineCount: 3, markCount: 2 });

  await page.waitForTimeout(350);
  await page.screenshot({ path: path.join(outDir, 'workbench-live.png'), fullPage: false });

  // 10. Hard anti-lookahead replay_to (mid-bar 150) + replay screenshot
  const midBar150Ms = BASE_MS + 150 * HOUR + HOUR / 2;
  const replayRes = await client.callTool({
    name: 'replay_to',
    arguments: { asOfMs: midBar150Ms },
  });
  assert.ok(!replayRes.isError, `replay_to failed: ${JSON.stringify(replayRes)}`);
  const replayData = replayRes.structuredContent;
  assert.equal(replayData.replay.active, true);
  assert.equal(replayData.replay.asOfMs, midBar150Ms);
  await page.waitForTimeout(300);

  const uiReplayState = await page.evaluate(() => window.__JANUS_WORKBENCH__.getState());
  assert.equal(uiReplayState.snapshot.meta.hasUnclosedTail, false);
  assert.ok(uiReplayState.bars.at(-1).closeMs <= midBar150Ms);
  assert.equal(uiReplayState.drawings.some((d) => d.id === 'past-drawing'), true);
  assert.equal(uiReplayState.drawings.some((d) => d.id === 'future-drawing'), false);
  assert.equal(uiReplayState.marks.some((m) => m.id === 'mk-past'), true);
  assert.equal(uiReplayState.marks.some((m) => m.id === 'mk-future'), false);

  const vpReplay = (await client.callTool({
    name: 'get_viewport_snapshot',
    arguments: { includeBars: true },
  })).structuredContent;
  assert.equal(vpReplay.viewport.drawings.some((d) => d.id === 'future-drawing'), false);
  assert.equal(vpReplay.viewport.drawings.some((d) => d.id === 'past-drawing'), true);
  assert.equal(vpReplay.viewport.drawings.some((d) => d.id === privateId), false);
  await page.screenshot({ path: path.join(outDir, 'workbench-replay.png'), fullPage: false });

  // 11. exit_replay restores live bars + future drawing + future mark
  const exitRes = await client.callTool({ name: 'exit_replay', arguments: {} });
  assert.ok(!exitRes.isError, `exit_replay failed: ${JSON.stringify(exitRes)}`);
  await page.waitForTimeout(300);
  const uiRestored = await page.evaluate(() => window.__JANUS_WORKBENCH__.getState());
  assert.equal(uiRestored.replay.active, false);
  assert.equal(uiRestored.barCount, directBars.meta.barCount);
  assert.equal(uiRestored.drawings.some((d) => d.id === 'future-drawing'), true);
  assert.equal(uiRestored.marks.some((m) => m.id === 'mk-future'), true);

  // 12. capture_chart returns valid PNG MCP image block + preserves private sketch
  const capRes = await client.callTool({
    name: 'capture_chart',
    arguments: { format: 'png', pixelRatio: 2 },
  });
  assert.ok(!capRes.isError, `capture_chart failed: ${JSON.stringify(capRes)}`);
  const imgBlock = capRes.content.find((c) => c.type === 'image');
  assert.ok(imgBlock, 'expected image content block');
  assert.equal(imgBlock.mimeType, 'image/png');
  const pngBytes = Buffer.from(imgBlock.data, 'base64');
  // Valid PNG magic header: 89 50 4E 47 0D 0A 1A 0A
  assert.equal(pngBytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'invalid PNG signature');
  fs.writeFileSync(path.join(outDir, 'mcp-capture-chart.png'), pngBytes);

  const afterCaptureState = await page.evaluate(() => window.__JANUS_WORKBENCH__.getState());
  assert.equal(
    afterCaptureState.drawings.some((d) => d.id === privateId && d.meta.private === true),
    true,
    'private owner sketch must still exist after public capture_chart',
  );

  // 13. M3: Single native TradeCanvas toolbar (no custom #topbar, native toolbar buttons present)
  const toolbarAudit = await page.evaluate(() => ({
    hasCustomTopbar: Boolean(document.getElementById('topbar')),
    hasLayoutBtn: Boolean(document.querySelector('[data-host-button="janus-layout"]')),
    hasStudiesBtn: Boolean(document.querySelector('[data-host-button="janus-studies"]')),
    hasReplayBtn: Boolean(document.querySelector('[data-host-button="janus-replay"]')),
    hasLookBtn: Boolean(document.querySelector('[data-host-button="janus-look"]')),
    hasBridgeBtn: Boolean(document.querySelector('[data-host-button="janus-bridge"]')),
    hasSnapshotStatus: Boolean(document.querySelector('[data-host-item="janus-snapshot"]')),
  }));
  assert.equal(toolbarAudit.hasCustomTopbar, false, 'legacy #topbar must be removed');
  assert.equal(toolbarAudit.hasLayoutBtn, true, 'expected native janus-layout toolbar button');
  assert.equal(toolbarAudit.hasStudiesBtn, true, 'expected native janus-studies toolbar button');
  assert.equal(toolbarAudit.hasReplayBtn, true, 'expected native janus-replay toolbar button');
  assert.equal(toolbarAudit.hasLookBtn, true, 'expected native janus-look toolbar button');
  assert.equal(toolbarAudit.hasBridgeBtn, true, 'expected native janus-bridge toolbar button');
  assert.equal(toolbarAudit.hasSnapshotStatus, true, 'expected native janus-snapshot status item');

  // 14. M3: Multi-chart grid layout switch (1x1 -> 1x2 -> 1x1)
  const initialLayout = await page.evaluate(() => window.__JANUS_WORKBENCH__.getGridLayout());
  assert.equal(initialLayout, '1x1');
  await page.evaluate(() => window.__JANUS_WORKBENCH__.setGridLayout('1x2'));
  await page.waitForTimeout(300);
  const splitLayout = await page.evaluate(() => window.__JANUS_WORKBENCH__.getGridLayout());
  assert.equal(splitLayout, '1x2');
  await page.screenshot({ path: path.join(outDir, 'workbench-grid-1x2.png'), fullPage: false });
  await page.evaluate(() => window.__JANUS_WORKBENCH__.setGridLayout('1x1'));
  await page.waitForTimeout(250);
  assert.equal(await page.evaluate(() => window.__JANUS_WORKBENCH__.getGridLayout()), '1x1');

  // 15. M3: Live WS bar tick flows mock WS -> market-core -> 127.0.0.1 WS -> Chrome UI, ignored in replay
  await page.waitForFunction(() => window.__JANUS_WORKBENCH__.getStreamState() === 'connected', {
    timeout: 5_000,
  });
  const liveBefore = await page.evaluate(() => window.__JANUS_WORKBENCH__.getState());
  const btcSocket = [...mockSockets].reverse().find((s) => s.url.includes('btcusdt@kline_1h') && s.readyState === 1);
  assert.ok(btcSocket, 'expected active mock upstream WS for btcusdt@kline_1h');
  const lastLiveBar = liveBefore.bars.at(-1);
  const tickedClose = Number((lastLiveBar.close + 25).toFixed(2));
  btcSocket.pushJson({
    e: 'kline',
    s: 'BTCUSDT',
    k: {
      t: lastLiveBar.openMs,
      T: lastLiveBar.closeMs - 1,
      s: 'BTCUSDT',
      i: '1h',
      o: String(lastLiveBar.open),
      h: String(Math.max(lastLiveBar.high, tickedClose)),
      l: String(Math.min(lastLiveBar.low, tickedClose)),
      c: String(tickedClose),
      v: String(lastLiveBar.volume + 5),
      x: false,
    },
  });
  await page.waitForFunction(
    (expected) => window.__JANUS_WORKBENCH__.getState().bars.at(-1)?.close === expected,
    tickedClose,
    { timeout: 5_000 },
  );
  const liveAfter = await page.evaluate(() => window.__JANUS_WORKBENCH__.getState());
  assert.notEqual(liveAfter.snapshotVersion, liveBefore.snapshotVersion, 'live tick must advance snapshotVersion');

  // Verify MCP get_snapshot hits the live-ticked snapshotVersion from cache
  const cachedLiveSnap = await client.callTool({
    name: 'get_snapshot',
    arguments: { snapshotVersion: liveAfter.snapshotVersion },
  });
  assert.ok(!cachedLiveSnap.isError, 'live-ticked snapshotVersion must exist in market-core cache');
  assert.equal(cachedLiveSnap.structuredContent.bars.at(-1).close, tickedClose);

  // Enter replay and ensure an incoming WS tick is strictly dropped
  const replayCheck = await client.callTool({
    name: 'replay_to',
    arguments: { asOfMs: midBar150Ms },
  });
  assert.ok(!replayCheck.isError);
  await page.waitForTimeout(250);
  const replayVersionBeforeTick = await page.evaluate(() => window.__JANUS_WORKBENCH__.getState().snapshotVersion);
  const droppedClose = Number((tickedClose + 999).toFixed(2));
  btcSocket.pushJson({
    e: 'kline',
    s: 'BTCUSDT',
    k: {
      t: lastLiveBar.openMs,
      T: lastLiveBar.closeMs - 1,
      s: 'BTCUSDT',
      i: '1h',
      o: String(lastLiveBar.open),
      h: String(Math.max(lastLiveBar.high, droppedClose)),
      l: String(lastLiveBar.low),
      c: String(droppedClose),
      v: String(lastLiveBar.volume + 50),
      x: false,
    },
  });
  await page.waitForTimeout(200);
  assert.equal(
    await page.evaluate(() => window.__JANUS_WORKBENCH__.getState().snapshotVersion),
    replayVersionBeforeTick,
    'live ticks must be ignored during replay',
  );

  // 16. M3: MCP tool #14 get_market_analysis parity & anti-lookahead
  const analysisRes = await client.callTool({
    name: 'get_market_analysis',
    arguments: {
      market: { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' },
      timeframe: '1h',
      asOfMs: midBar150Ms,
      limit: 220,
    },
  });
  assert.ok(!analysisRes.isError, `get_market_analysis failed: ${JSON.stringify(analysisRes)}`);
  const analysis = analysisRes.structuredContent;
  assert.equal(analysis.meta.hasUnclosedTail, false);
  assert.ok((analysis.candlePatterns ?? []).every((h) => h.openMs < midBar150Ms));
  assert.ok((analysis.fairValueGaps ?? []).every((g) => g.formedOpenMs < midBar150Ms));
  assert.ok((analysis.orderBlocks ?? []).every((ob) => ob.formedOpenMs < midBar150Ms));
  assert.ok((analysis.divergences ?? []).every((d) => d.confirmedOpenMs < midBar150Ms));
  assert.ok((analysis.sessionVolumeProfiles ?? []).every((p) => p.endOpenMs < midBar150Ms));

  // Restore live mode cleanly
  await client.callTool({ name: 'exit_replay', arguments: {} });
  await page.waitForTimeout(250);

  // Redline checks
  assert.deepEqual(nonLoopbackRequests, [], `non-loopback requests detected: ${nonLoopbackRequests.join(', ')}`);
  assert.deepEqual(pageErrors, [], `uncaught page errors: ${pageErrors.join(' | ')}`);

  const summary = {
    passed: true,
    assertions: 16,
    viteOrigin,
    bridgeUrl: bridge.wsUrl,
    snapshotVersion: liveAfter.snapshotVersion,
    gaps: directBars.meta.gaps,
    liveBarCount: directBars.meta.barCount,
    replayBarCount: uiReplayState.barCount,
    replayLastCloseMs: uiReplayState.bars.at(-1).closeMs,
    replayCutoffMs: midBar150Ms,
    toolbarAudit,
    analysisCounts: {
      candlePatterns: analysis.candlePatterns?.length ?? 0,
      fairValueGaps: analysis.fairValueGaps?.length ?? 0,
      orderBlocks: analysis.orderBlocks?.length ?? 0,
      divergences: analysis.divergences?.length ?? 0,
      sessionVolumeProfiles: analysis.sessionVolumeProfiles?.length ?? 0,
    },
    capturedPngBytes: pngBytes.length,
    capturedDimensions: {
      width: capRes.structuredContent.width,
      height: capRes.structuredContent.height,
    },
    nonLoopbackRequests,
    pageErrors,
    consoleErrors,
  };
  fs.writeFileSync(path.join(outDir, 'e2e-report.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
} finally {
  if (browser) await browser.close();
  await Promise.allSettled([client.close(), server.close(), bridge.close()]);
  await marketCore.close();
  await vite.close();
}
