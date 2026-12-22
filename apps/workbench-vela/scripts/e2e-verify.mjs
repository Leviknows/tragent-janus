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

const HOUR = 3_600_000;
const BASE_MS = Date.UTC(2025, 0, 1, 0, 0, 0);
const TOTAL_BARS = 220;
const GAP_INDICES = new Set([100, 101]);
const NOW_MS = BASE_MS + (TOTAL_BARS - 1) * HOUR + HOUR / 2;

const midBar150Ms = BASE_MS + 150 * HOUR + HOUR / 2;
const query = {
  market: { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' },
  timeframe: '1h',
  limit: TOTAL_BARS,
};
const indicators = [{ kind: 'vegas' }, { kind: 'rsi', params: { period: 14 } }];
const privateId = 'owner-private-sketch';
const privateText = 'Owner secret thesis';

// Use the workbench fixture clock and exchange rows. Only the upstream exchanges are mocked.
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

async function fetchImpl(input) {
  const { hostname, pathname, searchParams } = new URL(input);
  const limit = Number(searchParams.get('limit') ?? 1000);
  if (hostname === 'api.binance.com' || hostname === 'fapi.binance.com') {
    if (pathname.endsWith('/ticker/24hr')) {
      const last = binanceRows.at(-1);
      return Response.json({
        symbol: searchParams.get('symbol'), lastPrice: last[4], openPrice: binanceRows[0][1],
        highPrice: last[2], lowPrice: last[3], volume: last[5], closeTime: NOW_MS,
      });
    }
    const endTime = Number(searchParams.get('endTime') ?? Infinity);
    return Response.json(binanceRows.filter(row => row[0] <= endTime).slice(-limit));
  }
  if (hostname === 'www.okx.com') {
    if (pathname === '/api/v5/market/ticker') {
      const last = okxRows[0];
      return Response.json({ code: '0', data: [{
        instId: searchParams.get('instId'), last: last[4], open24h: okxRows.at(-1)[1],
        high24h: last[2], low24h: last[3], vol24h: last[5], ts: String(NOW_MS),
      }] });
    }
    const after = Number(searchParams.get('after') ?? Infinity);
    return Response.json({ code: '0', data: okxRows.filter(row => Number(row[0]) < after).slice(0, limit) });
  }
  throw new Error(`Unexpected exchange host: ${hostname}`);
}

const mockSockets = new Set();
class MockUpstreamSocket extends EventEmitter {
  readyState = 1;

  constructor(url) {
    super();
    this.url = url;
    mockSockets.add(this);
    queueMicrotask(() => this.emit('open'));
  }

  send() {}

  close() {
    this.readyState = 3;
    mockSockets.delete(this);
    this.emit('close');
  }

  pushBar(bar, close, volumeDelta) {
    assert.equal(this.readyState, 1, 'Cannot inject a tick into a closed exchange socket');
    this.emit('message', JSON.stringify({
      e: 'kline', s: 'BTCUSDT',
      k: {
        t: bar.openMs, T: bar.closeMs - 1, s: 'BTCUSDT', i: '1h',
        o: String(bar.open), h: String(Math.max(bar.high, close)), l: String(Math.min(bar.low, close)),
        c: String(close), v: String(bar.volume + volumeDelta), x: false,
      },
    }));
  }
}

const marketCore = createMarketCore({
  fetchImpl,
  now: () => NOW_MS,
  createWebSocket: url => new MockUpstreamSocket(url),
  quotePollMs: 60_000,
  rateLimits: {
    binance: { capacity: 200, refillRate: 100 },
    okx: { capacity: 200, refillRate: 100 },
  },
});
const workbenchHub = createWorkbenchHub({ marketCore });
const server = createJanusMcpServer({ marketCore, workbench: workbenchHub });
const client = new Client({ name: 'janus-workbench-vela-e2e', version: '0.1.0' });
const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();

async function callTool(name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) assert.fail(`${name} failed: ${result.content.find(c => c.type === 'text')?.text}`);
  assert.ok(result.structuredContent, `${name} returned no structured content`);
  return result;
}

async function mcp(name, args) {
  return (await callTool(name, args)).structuredContent;
}

async function assertPrivateDenied(name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, `${name} must reject a private drawing`);
  const error = result.content.find(c => c.type === 'text');
  assert.ok(error, `${name} returned no error details`);
  assert.equal(JSON.parse(error.text).error.code, 'PRIVACY_VIOLATION');
}

async function readUi(page) {
  return page.evaluate(async () => {
    const wb = window.__JANUS_WORKBENCH__;
    await wb.adapter.whenReady();
    const chart = wb.adapter.getChart();
    await chart.historyComplete();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return {
      ...wb.getState(),
      stream: wb.getStreamState(),
      native: {
        offline: chart.market.offline,
        bounds: chart.replay.bounds,
        close: chart.renderer.dataWindowReadout()?.ohlc?.c,
        drawingLabels: chart.drawings.all().map(d => d.text?.value),
        marks: chart.marks.all().map(m => m.id),
      },
    };
  });
}

async function screenshot(page, filename) {
  // Keep both ends of each trendline in view, even with the AI panel open and two cells.
  await page.evaluate(async () => {
    const { adapter } = window.__JANUS_WORKBENCH__;
    for (const { chart } of adapter.getWorkspace().cells()) chart.setVisibleRangePreset('ALL');
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await page.screenshot({ path: path.join(outDir, filename), fullPage: false });
}

async function waitForLive(page) {
  await page.waitForFunction(() => window.__JANUS_WORKBENCH__.getStreamState() === 'connected');
  const socket = [...mockSockets].find(s => s.url.endsWith('/btcusdt@kline_1h') &&
    new URL(s.url).hostname === 'stream.binance.com');
  assert.ok(socket, 'Expected an active Binance spot BTCUSDT 1h subscription');
  assert.equal(socket.readyState, 1, 'Expected the mock exchange socket to be open');
  assert.equal(await page.evaluate(() => window.__JANUS_WORKBENCH__.adapter.getChart().market.offline), false);
  return socket;
}

const ids = items => items.map(item => item.id).sort();

function assertOverlays(ui, vp, replay) {
  const publicIds = replay ? ['past-drawing'] : ['future-drawing', 'past-drawing'];
  const publicText = replay ? ['Past support'] : ['Future swing', 'Past support'];
  const marks = replay ? ['mk-past'] : ['mk-future', 'mk-past'];
  assert.deepEqual(ids(ui.drawings), [...publicIds, privateId].sort());
  assert.deepEqual(ids(vp.viewport.drawings), publicIds, 'MCP must only see public drawings within the cutoff');
  assert.deepEqual(ui.native.drawingLabels.sort(), [...publicText, privateText].sort());
  assert.deepEqual(ids(ui.marks), marks);
  assert.deepEqual(ui.native.marks.sort(), marks);
  assert.deepEqual(ids(vp.marks), marks);
  assert.deepEqual(ids(vp.priceLines), ['pl-entry', 'pl-sl', 'pl-tp']);
  assert.deepEqual(vp.priceLines, ui.priceLines);
}

// 12. Use a real edit so capture cannot pass by reconstructing drawings without their history.
async function verifyCapture(page, anchors, snapshotVersion) {
  const id = 'capture-history-probe';
  const text = 'Capture history probe';
  const original = '#ffea00';
  const edited = '#00e5ff';
  const probe = await mcp('draw', {
    id, kind: 'trend_line', author: 'agent', anchors, text, style: { color: original, lineWidth: 3 },
  });
  assert.equal(probe.meta.private, false);
  assert.equal(probe.style.color, original);
  await mcp('update_drawing', { id, patch: { style: { color: edited } } });

  const history = () => page.evaluate(({ id, text, privateId, privateText }) => {
    const { adapter } = window.__JANUS_WORKBENCH__;
    const drawings = adapter.getChart().drawings;
    const native = drawings.all();
    const items = adapter.getDrawings();
    return {
      canUndo: drawings.canUndo(),
      canRedo: drawings.canRedo(),
      color: items.find(d => d.id === id)?.style.color,
      nativeColor: native.find(d => d.text?.value === text)?.style.lineColor,
      privatePresent: items.some(d => d.id === privateId && d.meta.private && d.meta.author === 'owner') &&
        native.some(d => d.type === 'hline' && d.text?.value === privateText && d.visible),
    };
  }, { id, text, privateId, privateText });

  const before = await history();
  assert.equal(before.canUndo, true, 'The trendline edit must be undoable before capture');
  assert.equal(before.color, edited);
  assert.equal(before.nativeColor, edited);
  assert.equal(before.privatePresent, true);

  const capture = await callTool('capture_chart', { format: 'png', pixelRatio: 2 });
  const image = capture.content.find(c => c.type === 'image');
  assert.equal(image?.mimeType, 'image/png', 'Expected an MCP PNG image block');
  assert.equal(capture.structuredContent.snapshotVersion, snapshotVersion);
  const png = Buffer.from(image.data, 'base64');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.equal(width, capture.structuredContent.width);
  assert.equal(height, capture.structuredContent.height);
  assert.ok(width >= 1400 && height >= 800, `Unexpected PNG dimensions: ${width}x${height}`);
  const matchesPlot = await page.evaluate(({ width, height }) => {
    return window.devicePixelRatio === 2 && [...document.querySelectorAll('#chart-host canvas')].some(canvas => {
      const rect = canvas.getBoundingClientRect();
      return Math.abs(rect.width * 2 - width) <= 2 && Math.abs(rect.height * 2 - height) <= 2;
    });
  }, { width, height });
  assert.ok(matchesPlot, 'PNG must match the chart canvas at 2x DPR');
  fs.writeFileSync(path.join(outDir, 'mcp-capture-chart.png'), png);

  const after = await history();
  assert.equal(after.privatePresent, true, 'Public capture must preserve the private sketch');
  assert.equal(after.canUndo, true, 'Public capture must preserve native undo history');
  assert.deepEqual(after, before);
  assert.equal(await page.evaluate(() => window.__JANUS_WORKBENCH__.adapter.undo()), true);
  const undone = await history();
  assert.equal(undone.canRedo, true);
  assert.equal(undone.color, original);
  assert.equal(undone.nativeColor, original);
  assert.equal(await page.evaluate(() => window.__JANUS_WORKBENCH__.adapter.redo()), true);
  const redone = await history();
  assert.equal(redone.color, edited);
  assert.equal(redone.nativeColor, edited);
  assert.equal(redone.privatePresent, true);
  assert.equal((await mcp('remove_drawing', { id })).removed, true);

  return {
    capturedPngBytes: png.length, capturedDimensions: { width, height },
    undoRedo: { canUndoBefore: before.canUndo, canUndoAfter: after.canUndo, undo: undone.color, redo: redone.color },
  };
}

// 13. Inspect the native chrome itself, excluding labels from the Janus side panel.
async function verifyTopbar(page) {
  const required = [
    'indicators', 'janus.layout', 'janus.replay', 'janus.theme',
    'janus.private', 'janus.bridge', 'janus.snapshot',
  ];
  const audit = await page.evaluate(() => {
    const topbars = document.querySelectorAll('.vela-widget-topbar');
    const buttons = [...(topbars[0]?.querySelectorAll('button') ?? [])];
    const labels = buttons.filter(b => !b.dataset.actionId && b.checkVisibility())
      .map(b => b.getAttribute('aria-label') || b.title || b.textContent.trim());
    return {
      hasCustomTopbar: Boolean(document.getElementById('topbar')),
      nativeTopbars: topbars.length,
      actionIds: buttons.filter(b => b.matches('[data-action-id]')).map(b => b.dataset.actionId),
      locale: window.__JANUS_WORKBENCH__.adapter.getChart().i18n.locale,
      chineseLabels: ['撤销', '重做', '全屏'].filter(label => labels.includes(label)).length,
      indicatorsLabel: buttons.find(b => b.dataset.actionId === 'indicators' && b.checkVisibility())?.textContent.trim(),
    };
  });
  assert.equal(audit.hasCustomTopbar, false);
  assert.equal(audit.nativeTopbars, 1);
  for (const id of required) {
    assert.equal(audit.actionIds.filter(value => value === id).length, 1, `Expected one native ${id} button`);
  }
  assert.equal(audit.actionIds.filter(id => id === 'janus.studies').length, 0);
  assert.equal(audit.locale, 'zh-CN');
  assert.equal(audit.chineseLabels, 3, 'Expected visible zh-CN undo, redo and fullscreen labels');
  assert.equal(audit.indicatorsLabel, '指标');
  return audit;
}

// 14. Vela's serialized IDs differ from Janus IR IDs. Compare the entire secondary document
// against just the two public trendlines, including the native IDs and drawing text.
async function verifyGrid(page) {
  assert.equal(await page.evaluate(() => window.__JANUS_WORKBENCH__.getGridLayout()), '1x1');
  await page.evaluate(async () => {
    const wb = window.__JANUS_WORKBENCH__;
    wb.setGridLayout('1x2');
    await wb.adapter.whenReady();
    wb.setGridSync({ drawings: true });
  });
  const grid = await page.evaluate(async () => {
    const wb = window.__JANUS_WORKBENCH__;
    const { adapter } = wb;
    const ws = adapter.getWorkspace();
    const cells = ws.cells();
    await Promise.all(cells.map(cell => cell.chart.ready()));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const secondary = cells.find(cell => cell.chart !== adapter.getChart());
    const documents = chart => chart.drawings.toJSON().drawings.map(d => ({
      id: d.id, type: d.type, text: d.text?.value, anchors: d.anchors,
    })).sort((a, b) => a.id.localeCompare(b.id));
    return {
      layout: wb.getGridLayout(), cells: cells.length,
      linked: adapter.getGridSync().drawings, nativeSync: Boolean(ws.sync.get('drawings')),
      primary: documents(adapter.getChart()), secondary: secondary && documents(secondary.chart),
    };
  });
  assert.equal(grid.layout, '1x2');
  assert.equal(grid.cells, 2);
  assert.equal(grid.linked, true);
  assert.equal(grid.nativeSync, false, 'Native Vela drawing sync would bypass the privacy filter');
  const publicDocs = grid.primary.filter(d => d.type === 'trendline');
  assert.deepEqual(publicDocs.map(d => d.text).sort(), ['Future swing', 'Past support']);
  assert.ok(grid.primary.some(d => d.type === 'hline' && d.text === privateText));
  assert.ok(grid.secondary?.length, 'Expected public copies in the secondary cell');
  const privateCopies = grid.secondary.filter(d => d.type === 'hline' || d.text === privateText || d.id.includes(privateId));
  assert.equal(privateCopies.length, 0, 'Private sketches must never be mirrored');
  assert.deepEqual(grid.secondary, publicDocs.map(d => ({ ...d, id: 'janus-public:' + d.id })));
  await screenshot(page, 'workbench-vela-grid-1x2.png');
  await page.evaluate(() => {
    const wb = window.__JANUS_WORKBENCH__;
    wb.setGridSync({ drawings: false });
    wb.setGridLayout('1x1');
  });
  assert.equal(await page.evaluate(() => window.__JANUS_WORKBENCH__.getGridLayout()), '1x1');
  assert.equal(await page.evaluate(() => window.__JANUS_WORKBENCH__.adapter.getWorkspace().cells().length), 1);
  return { nativeSync: grid.nativeSync, publicCopies: grid.secondary.length, privateCopies: privateCopies.length };
}

// 15. Observe both the WS frame that reached the browser and Vela's own price readout.
async function verifyStreaming(page, bridgeBars, replayVersion) {
  const socket = await waitForLive(page);
  const before = await readUi(page);
  const last = before.bars.at(-1);
  const tickedClose = Number((last.close + 25).toFixed(2));
  socket.pushBar(last, tickedClose, 5);
  await page.waitForFunction(
    close => window.__JANUS_WORKBENCH__.getState().bars.at(-1)?.close === close,
    tickedClose, { timeout: 5_000 },
  );
  const after = await readUi(page);
  assert.notEqual(after.snapshotVersion, before.snapshotVersion, 'Live tick must advance snapshotVersion');
  assert.equal(after.native.offline, false, 'Expected the live provider to stay subscribed');
  assert.equal(Number(after.native.close.replace(/[,\s]/g, '')), tickedClose, 'Native close did not advance');
  assert.ok(bridgeBars.some(b => b.snapshotVersion === after.snapshotVersion && b.close === tickedClose),
    'Expected a loopback live_bar frame with the displayed version and price');
  const cached = await mcp('get_snapshot', { snapshotVersion: after.snapshotVersion });
  assert.equal(cached.meta.snapshotVersion, after.snapshotVersion);
  assert.equal(cached.bars.at(-1).close, tickedClose);
  assert.deepEqual(cached.bars, after.bars);

  // Keep the shared upstream alive when the workbench unsubscribes in replay.
  // A message emitted on a closed mock socket would make the negative test vacuous.
  let observedTick;
  const stop = marketCore.subscribeBars(query, event => {
    if (event.type === 'live_bar') observedTick = event;
  });
  try {
    const replay = await mcp('replay_to', { asOfMs: midBar150Ms });
    assert.equal(replay.snapshotVersion, replayVersion);
    const frozen = await readUi(page);
    assert.equal(frozen.snapshotVersion, replayVersion);
    assert.equal(frozen.stream, 'disconnected');
    const droppedClose = tickedClose + 999;
    socket.pushBar(last, droppedClose, 50);
    assert.equal(observedTick?.bar.close, droppedClose, 'market-core must process the second tick');

    // This round trip over the same ordered WS also drains any earlier stream frame.
    const vp = await mcp('get_viewport_snapshot', { includeBars: true });
    const current = await readUi(page);
    assert.equal(current.replay.active, true);
    assert.equal(current.snapshotVersion, frozen.snapshotVersion, 'Replay must ignore live ticks');
    assert.deepEqual(current.bars, frozen.bars);
    assert.equal(current.native.close, frozen.native.close);
    assert.equal(vp.viewport.snapshotVersion, frozen.snapshotVersion);
    assert.deepEqual(vp.bars, frozen.bars);
    return after.snapshotVersion;
  } finally {
    stop();
  }
}

// 16. Tool #14 must agree with the UI analysis fetched by version. Even a later fill
// or break of an older zone must refer to a fully closed bar in this replay.
async function verifyAnalysis(page, replay) {
  const analysis = await mcp('get_market_analysis', { ...query, asOfMs: midBar150Ms });
  assert.equal(analysis.meta.snapshotVersion, replay.snapshotVersion);
  assert.equal(analysis.meta.asOfMs, midBar150Ms);
  assert.equal(analysis.meta.hasUnclosedTail, false);
  assert.equal(analysis.meta.barCount, replay.bars.length);
  await page.waitForFunction(
    version => window.__JANUS_WORKBENCH__.getAnalysis()?.meta.snapshotVersion === version,
    replay.snapshotVersion,
  );
  assert.deepEqual(analysis, await page.evaluate(() => window.__JANUS_WORKBENCH__.getAnalysis()));
  const closedOpens = new Set(replay.bars.map(bar => bar.openMs));
  const fields = {
    candlePatterns: ['openMs'],
    fairValueGaps: ['openMs', 'formedOpenMs', 'filledAtOpenMs'],
    orderBlocks: ['openMs', 'formedOpenMs', 'swingOpenMs', 'brokenAtOpenMs'],
    divergences: ['fromOpenMs', 'toOpenMs', 'confirmedOpenMs'],
    sessionVolumeProfiles: ['startOpenMs', 'endOpenMs'],
  };
  const counts = {};
  for (const [detector, times] of Object.entries(fields)) {
    const hits = analysis[detector];
    assert.ok(Array.isArray(hits), `Expected ${detector} analysis`);
    counts[detector] = hits.length;
    for (const hit of hits) {
      for (const key of times) {
        if (hit[key] !== null) assert.ok(closedOpens.has(hit[key]), `${detector}.${key} outside replay`);
      }
    }
  }
  return counts;
}

async function verifyLocalAssets(root) {
  assert.equal(await root.locator('img:not([src^="data:image/svg+xml"])').count(), 0,
    'Expected only embedded SVG images');
  // Inline SVG namespace declarations identify the markup, not a resource to fetch.
  const urls = await root.evaluate(el => el.innerHTML
    .replace(/\sxmlns(:\w+)?="http:\/\/www\.w3\.org\/(?:2000\/svg|1999\/xlink)"/g, '')
    .match(/(?:https?:)?\/\/[^\s"'<>]+/gi) ?? []);
  assert.deepEqual(urls, [], 'Unexpected URLs in the workbench UI');
  return root.locator('img').count();
}

async function assertAiPanel(page) {
  const ai = page.locator('#chart-host #ai-panel');
  await ai.waitFor({ state: 'visible' });
  await ai.locator('#version').waitFor({ state: 'visible' });
  // The empty extension slot has no height until a plugin mounts content.
  assert.equal(await ai.locator('#janus-external-panel-mount').count(), 1);
}

async function openAiPanel(page) {
  await page.evaluate(() => window.__JANUS_WORKBENCH__.openAiPanel());
  await assertAiPanel(page);
}

const sidebarSelector = '#chart-host [data-vela-sidebar] .vela-sidebar';

async function openWatchlist(page) {
  await page.locator(sidebarSelector).locator('button[data-panel-id="janus.watchlist"]').click();
  const panel = page.locator('#chart-host .janus-watchlist-panel');
  await panel.waitFor({ state: 'visible' });
  await panel.locator('.janus-wl-row').first().waitFor({ state: 'visible' });
  return panel;
}

// 17. Exercise the actual sidebar buttons after the public and private drawings exist.
async function verifySidebar(page) {
  const sidebar = page.locator(sidebarSelector);
  await sidebar.waitFor({ state: 'visible' });
  const panelIds = await sidebar.locator('button[data-panel-id]:visible').evaluateAll(
    buttons => buttons.map(button => button.dataset.panelId),
  );
  for (const id of ['janus.watchlist', 'janus.analysis', 'janus.drawings', 'janus.ai', 'objects', 'dataWindow']) {
    assert.equal(panelIds.filter(value => value === id).length, 1, `Expected one sidebar button for ${id}`);
  }

  const watchlist = await openWatchlist(page);
  const watchlistRows = await watchlist.locator('.janus-wl-row').count();
  assert.ok(watchlistRows > 0, 'Expected watchlist rows');
  assert.equal(await watchlist.locator('.janus-wl-row:has(img.janus-wl-coin)').count(), watchlistRows);
  const localImages = await verifyLocalAssets(watchlist);

  await sidebar.locator('button[data-panel-id="janus.analysis"]').click();
  await page.locator('#chart-host .janus-analysis-panel #analysis-summary').waitFor({ state: 'visible' });

  await sidebar.locator('button[data-panel-id="janus.drawings"]').click();
  const drawings = page.locator('#chart-host .janus-drawings-panel');
  for (const selector of ['#drawing-list', '#public-count', '#private-count']) {
    await drawings.locator(selector).waitFor({ state: 'visible' });
  }
  const publicCount = Number(await drawings.locator('#public-count').textContent());
  const privateCount = Number(await drawings.locator('#private-count').textContent());
  assert.equal(publicCount, 2);
  assert.equal(privateCount, 1);

  await sidebar.locator('button[data-panel-id="janus.ai"]').click();
  await assertAiPanel(page);
  return { panelIds, watchlistRows, localImages, publicCount, privateCount };
}

// 18. Check the quote cache immediately on replay entry, then inspect every rendered row.
async function verifyLiveQuotesAndReplayPause(page, replayActiveCheck) {
  if (replayActiveCheck) {
    assert.equal(await page.evaluate(() => window.__JANUS_WORKBENCH__.getQuotes().length), 0,
      'Replay must clear all live quotes immediately');
  }
  const watchlist = await openWatchlist(page);
  if (!replayActiveCheck) {
    await page.waitForFunction(() => window.__JANUS_WORKBENCH__.getQuotes().length > 0);
  }
  const quotes = await page.evaluate(() => window.__JANUS_WORKBENCH__.getQuotes());
  const banner = watchlist.locator('.janus-wl-banner');
  const rows = watchlist.locator('.janus-wl-row');
  const activePrice = watchlist.locator('.janus-wl-row.is-active .janus-wl-price');
  await activePrice.waitFor({ state: 'visible' });
  const prices = await rows.locator('.janus-wl-price').allTextContents();
  const changes = await rows.locator('.janus-wl-chg').allTextContents();
  assert.ok(prices.length > 0);
  assert.equal(prices.length, await rows.count());
  assert.equal(changes.length, prices.length);
  const quotedRows = prices.filter(price => price !== '—').length;
  if (replayActiveCheck) {
    assert.equal(quotes.length, 0);
    await banner.waitFor({ state: 'visible' });
    assert.match(await banner.textContent(), /回放/);
    assert.equal(quotedRows, 0, 'Watchlist leaked live prices in replay');
    assert.ok(changes.every(value => value === '—'), 'Watchlist leaked 24h changes in replay');
  } else {
    assert.equal(await banner.isVisible(), false);
    assert.ok(quotes.every(q => Number.isFinite(q.last) && Number.isFinite(q.changePercent)));
    assert.ok(quotedRows > 0, 'Expected a live watchlist price');
    const btc = quotes.find(q => q.marketId === 'BINANCE:BTCUSDT');
    assert.equal(Number((await activePrice.innerText()).replace(/[,\s]/g, '')), btc?.last,
      'Expected the active watchlist row to show the BTCUSDT quote');
  }
  return { quoteCount: quotes.length, rows: prices.length, quotedRows, banner: await banner.textContent() };
}

async function openTopbarDialog(page, trigger, selector, minWidth, minHeight) {
  await page.locator(`#chart-host .vela-widget-topbar ${trigger}`).click();
  const panel = page.locator(`.vela-dialog:has(${selector})`);
  const dialog = panel.locator(selector);
  await dialog.waitFor({ state: 'visible' });
  // Vela scales the panel on entry. Measure and capture the fully opened dialog.
  await panel.evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished));
  });
  const { width, height } = await panel.boundingBox();
  assert.ok(width >= minWidth && height >= minHeight, `Undersized ${selector}: ${width}x${height}`);
  return { dialog, width, height };
}

async function verifyColumns(dialog, selectors) {
  let right = 0;
  for (const selector of selectors) {
    const column = dialog.locator(selector);
    await column.waitFor({ state: 'visible' });
    const { x, width } = await column.boundingBox();
    assert.ok(x >= right - 1, `Expected ${selector} in a separate column`);
    right = x + width;
  }
}

async function closeDialog(page, dialog) {
  await page.keyboard.press('Escape');
  // Vela keeps the closed dialog mounted after the exit animation.
  await dialog.waitFor({ state: 'hidden' });
}

// 19. The same selected market must show its live quote and suppress it in replay.
async function verifySymbolDialog(page, replayActive = false) {
  const { dialog, width, height } = await openTopbarDialog(
    page, '.vela-widget-symbol', '.janus-symbol-dialog', 700, 480,
  );
  await verifyColumns(dialog, ['.janus-sd-list-pane', '.janus-sd-preview']);
  const tabs = await dialog.locator('.janus-sd-tab:visible').allTextContents();
  assert.deepEqual(tabs, ['全部', '现货', '永续', '自选']);
  await dialog.locator('select.janus-sd-venue').waitFor({ state: 'visible' });
  const marketId = await dialog.locator('.janus-sd-row[aria-selected="true"]').getAttribute('data-market-id');
  assert.equal(marketId, 'BINANCE:BTCUSDT');
  const preview = dialog.locator('.janus-sd-preview');
  assert.equal(await preview.locator('.janus-sd-preview-ticker').innerText(), query.market.symbol);
  await preview.getByRole('heading', { name: '其他交易形式' }).waitFor({ state: 'visible' });
  const siblings = await preview.locator('.janus-sd-sibling:visible').count();
  assert.ok(siblings >= 1, 'Expected other BTC trading pairs in the preview');
  const localImages = await verifyLocalAssets(dialog);
  assert.ok(localImages > 0, 'Expected embedded symbol and venue icons');

  const price = preview.locator('.janus-sd-price');
  await price.waitFor({ state: 'visible' });
  const displayedPrice = await price.innerText();
  if (replayActive) {
    assert.equal(displayedPrice, '—', 'Symbol preview leaked a live price in replay');
    assert.equal(await preview.locator('.janus-sd-change').textContent(), '');
    const status = preview.locator('.janus-sd-status-note.is-replay');
    await status.waitFor({ state: 'visible' });
    assert.match(await status.textContent(), /回放/);
    assert.equal(await page.evaluate(() => window.__JANUS_WORKBENCH__.getQuotes().length), 0);
  } else {
    const last = await page.evaluate(
      id => window.__JANUS_WORKBENCH__.getQuotes().find(q => q.marketId === id)?.last, marketId,
    );
    assert.ok(Number.isFinite(last), 'Expected a live BTCUSDT quote');
    assert.equal(Number(displayedPrice.replace(/[,\s]/g, '')), last);
    await preview.locator('.janus-sd-live-dot').waitFor({ state: 'visible' });
    await screenshot(page, 'workbench-vela-symbol-dialog.png');
  }
  await closeDialog(page, dialog);
  return { width, height, tabs, marketId, siblings, localImages, displayedPrice };
}

// 20. The unified library mounts one category at a time and searches across both sources.
async function verifyIndicatorDialog(page) {
  const { dialog, width, height } = await openTopbarDialog(
    page, '[data-action-id="indicators"]', '.janus-indicator-dialog', 880, 500,
  );
  await verifyColumns(dialog, ['.janus-id-nav', '.janus-id-cards', '.janus-id-detail']);
  const cards = dialog.locator('.janus-id-cards .janus-id-card');
  const canonicalCards = await dialog.locator('.janus-id-card[data-source="canonical"]').count();
  assert.ok(canonicalCards >= 7, 'Expected at least seven canonical indicator cards');
  await verifyLocalAssets(dialog);
  await screenshot(page, 'workbench-vela-indicator-dialog.png');

  await dialog.locator('.janus-id-nav [data-category="native_all"]').click();
  const native = dialog.locator('.janus-id-card[data-source="native"]');
  await native.first().waitFor({ state: 'visible' });
  const nativeCards = await native.count();
  assert.ok(nativeCards >= 20, 'Expected at least twenty native Vela indicator cards');
  await verifyLocalAssets(dialog);

  await dialog.locator('input.janus-id-search').fill('RSI');
  const rsi = dialog.locator('.janus-id-card[data-indicator-id="rsi-14"] .janus-id-card-title');
  await rsi.waitFor({ state: 'visible' });
  assert.match(await rsi.innerText(), /^RSI\b/);
  const filteredCards = await cards.count();
  assert.ok(filteredCards > 0 && filteredCards < nativeCards, 'RSI search must narrow the card list');
  await closeDialog(page, dialog);
  return { width, height, canonicalCards, nativeCards, filteredCards };
}

async function verify(page, viteOrigin, bridge, bridgeBars) {
  // 1. Pair through the real loopback bridge without keeping the token in the URL.
  const target = `${viteOrigin}/?bridgeUrl=${encodeURIComponent(bridge.wsUrl)}&token=${encodeURIComponent(bridge.token)}`;
  await page.goto(target, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__JANUS_WORKBENCH__?.isBridgeConnected());
  assert.equal(workbenchHub.isConnected(), true);
  assert.equal(page.url().includes('token='), false, 'Pairing token must be stripped from the URL');
  assert.equal(page.url().includes(bridge.token), false);

  // 2 & 3. Check actual visible controls and attribution, including opacity and viewport bounds.
  const { visibleTradingControls, attribution } = await page.evaluate(() => {
    function visible(el) {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
        rect.left < innerWidth && rect.top < innerHeight &&
        el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    const selectors = [
      '[data-role="trade"]', '[data-role="account"]', '[data-role="orderTicket"]', '[data-role="bracket"]',
      '[data-role="trading"]', '[data-role="orders"]', '[data-role="positions"]', '[data-role="orderEntry"]',
      '[data-role="buy"]', '[data-role="sell"]', '[data-role="tradingPanel"]', '[data-role="orderPanel"]',
      '[data-action-id="trade"]', '[data-action-id="account"]', '[data-action-id="orderTicket"]',
    ];
    const hits = [...document.querySelectorAll(selectors.join(','))].filter(visible)
      .map(el => el.dataset.role || el.dataset.actionId);
    for (const button of document.querySelectorAll('button, [role="button"]')) {
      const label = button.getAttribute('aria-label') || button.title || button.textContent.trim();
      if (/^(trade|trading|account|buy|sell|order ticket|place order|交易|账户|买入|卖出|下单)$/i.test(label)
          && visible(button)) hits.push(label);
    }
    const mark = [...document.querySelectorAll('#chart-host a[href*="vela"]')].find(visible);
    const rect = mark?.getBoundingClientRect();
    return {
      visibleTradingControls: hits,
      attribution: mark && { href: mark.href, width: rect.width, height: rect.height },
    };
  });
  assert.deepEqual(visibleTradingControls, [], 'Expected zero visible trading controls');
  assert.ok(attribution?.width > 0 && attribution.height > 0, 'Expected visible Vela attribution');

  // 4. The slot is mounted inside the native AI side panel.
  await openAiPanel(page);

  // 5. Compare the displayed snapshot, viewport, direct bars and canonical indicator points.
  const market = await mcp('set_market', { ...query, indicators });
  const ui = await readUi(page);
  const vp = await mcp('get_viewport_snapshot', { includeBars: true });
  const direct = await mcp('get_bars', query);
  assert.equal(ui.offline, false);
  assert.equal(ui.snapshotVersion, market.snapshotVersion);
  assert.equal(vp.viewport.snapshotVersion, market.snapshotVersion);
  assert.equal(direct.meta.snapshotVersion, market.snapshotVersion);
  assert.equal(market.barCount, TOTAL_BARS - GAP_INDICES.size);
  assert.equal(ui.barCount, market.barCount);
  assert.deepEqual(ui.snapshot, direct);
  assert.deepEqual(vp.bars, ui.bars);
  assert.deepEqual(ui.bars, direct.bars);
  assert.equal(ui.native.bounds.last, direct.bars.at(-1).openMs);
  assert.equal(direct.meta.hasUnclosedTail, true);
  assert.deepEqual(direct.meta.gaps, [
    { fromMs: BASE_MS + 100 * HOUR, toMs: BASE_MS + 101 * HOUR, missingBars: 2 },
  ]);
  assert.equal(vp.viewport.indicators.length, 2);
  assert.deepEqual(ui.indicators, vp.viewport.indicators.map(series => series.spec));
  assert.deepEqual(ui.indicators.map(spec => spec.kind).sort(), ['rsi', 'vegas']);
  for (const series of vp.viewport.indicators) {
    assert.equal(series.spec.source, 'canonical');
    assert.equal(series.snapshotVersion, market.snapshotVersion);
  }
  const canonical = await mcp('get_indicators', { snapshotVersion: market.snapshotVersion, indicators });
  assert.deepEqual(vp.viewport.indicators, canonical.series);

  const bars = direct.bars;
  const trend = (from, to) => [
    { timeMs: bars[from].openMs, price: bars[from].low },
    { timeMs: bars[to].openMs, price: bars[to].high },
  ];

  // 6. The untrusted label must reach the panel as literal text.
  const payload = 'Breakout <script>window.__xss=1</script>';
  const agent = await mcp('draw', {
    id: 'agent-xss-test', kind: 'trend_line', author: 'agent', tag: 'smc',
    text: payload, anchors: trend(80, 100),
  });
  assert.equal(agent.meta.author, 'agent');
  assert.equal(agent.meta.tag, 'smc');
  assert.equal(agent.meta.untrustedText, true);
  assert.ok((await page.locator('#drawing-list').textContent()).includes(payload));
  assert.equal(await page.locator('#drawing-list script').count(), 0);
  assert.equal(await page.evaluate(() => window.__xss), undefined, 'XSS payload must not execute');

  // 7. Add the private sketch locally. Neither MCP read nor write access is allowed.
  const ownerId = await page.evaluate(drawing => window.__JANUS_WORKBENCH__.addOwnerDrawing(drawing), {
    id: privateId, kind: 'horizontal_line', private: true, text: privateText,
    anchors: [{ timeMs: bars[90].openMs, price: bars[90].close }],
  });
  assert.equal(ownerId, privateId);
  const withPrivate = await mcp('get_viewport_snapshot', { includeBars: false });
  assert.deepEqual(ids(withPrivate.viewport.drawings), [agent.id]);
  await assertPrivateDenied('update_drawing', { id: privateId, patch: { text: 'hijack' } });
  await assertPrivateDenied('remove_drawing', { id: privateId });

  // 8. The public drawing remains editable and removable over MCP.
  const updated = await mcp('update_drawing', {
    id: agent.id, patch: { style: { color: '#22c55e' }, text: 'Updated breakout' },
  });
  assert.equal(updated.drawing.style.color, '#22c55e');
  assert.equal(updated.drawing.text, 'Updated breakout');
  assert.equal((await mcp('remove_drawing', { id: agent.id })).removed, true);

  // 9. Seed overlays on both sides of the replay boundary.
  await mcp('draw', {
    id: 'past-drawing', kind: 'trend_line', author: 'mcp', anchors: trend(80, 100),
    style: { color: '#3b82f6', lineWidth: 2, lineStyle: 'solid' }, text: 'Past support',
  });
  await mcp('draw', {
    id: 'future-drawing', kind: 'trend_line', author: 'agent', anchors: trend(185, 200),
    style: { color: '#f59e0b', lineWidth: 2, lineStyle: 'dashed' }, text: 'Future swing',
  });
  const midClose = bars.at(-2).close;
  const counts = await mcp('set_marks', {
    replace: true,
    priceLines: [
      { id: 'pl-entry', price: midClose, label: 'Entry', role: 'entry', lineStyle: 'solid', untrustedText: false },
      { id: 'pl-sl', price: midClose - 450, label: 'SL', role: 'stop_loss', lineStyle: 'dashed', untrustedText: false },
      { id: 'pl-tp', price: midClose + 650, label: 'TP', role: 'take_profit', lineStyle: 'dashed', untrustedText: false },
    ],
    marks: [
      { id: 'mk-past', timeMs: bars[90].openMs, label: 'S', title: 'Past signal', group: 'signals', kind: 'signal', untrustedText: true },
      { id: 'mk-future', timeMs: bars[195].openMs, label: 'F', title: 'Future event', group: 'events', kind: 'event', untrustedText: true },
    ],
  });
  assert.deepEqual(counts, { priceLineCount: 3, markCount: 2 });
  await waitForLive(page);
  assertOverlays(await readUi(page), await mcp('get_viewport_snapshot', { includeBars: false }), false);
  const sidebarAudit = await verifySidebar(page);
  const liveQuotes = await verifyLiveQuotesAndReplayPause(page, false);
  const liveSymbol = await verifySymbolDialog(page);
  const indicatorDialogAudit = await verifyIndicatorDialog(page);
  await openAiPanel(page);
  await screenshot(page, 'workbench-vela-live.png');

  // 10. The still-open bar at index 150 and every later bar must be absent.
  const replayResult = await mcp('replay_to', { asOfMs: midBar150Ms });
  assert.equal(replayResult.replay.active, true);
  assert.equal(replayResult.replay.asOfMs, midBar150Ms);
  const replayQuotes = await verifyLiveQuotesAndReplayPause(page, true);
  const replaySymbol = await verifySymbolDialog(page, true);
  const replay = await readUi(page);
  const vpReplay = await mcp('get_viewport_snapshot', { includeBars: true });
  assert.equal(replay.snapshotVersion, replayResult.snapshotVersion);
  assert.equal(vpReplay.viewport.snapshotVersion, replay.snapshotVersion);
  assert.equal(vpReplay.viewport.replay.active, true);
  assert.equal(vpReplay.viewport.replay.asOfMs, midBar150Ms);
  assert.equal(replay.replay.active, true);
  assert.equal(replay.snapshot.meta.hasUnclosedTail, false);
  assert.equal(replay.snapshot.meta.asOfMs, midBar150Ms);
  assert.ok(replay.bars.at(-1).closeMs <= midBar150Ms);
  assert.deepEqual(replay.bars, bars.filter(bar => bar.closed && bar.closeMs <= midBar150Ms));
  assert.deepEqual(vpReplay.bars, replay.bars);
  assert.equal(replay.native.bounds.last, replay.bars.at(-1).openMs);
  assert.equal(replay.native.offline, true);
  assert.equal(replay.stream, 'disconnected');
  assertOverlays(replay, vpReplay, true);
  await openAiPanel(page);
  await screenshot(page, 'workbench-vela-replay.png');

  // 11. Reattach the live provider and restore the full series and overlays.
  const exit = await mcp('exit_replay');
  assert.equal(exit.replay.active, false);
  await waitForLive(page);
  const restored = await readUi(page);
  assert.equal(restored.replay.active, false);
  assert.equal(restored.barCount, direct.meta.barCount);
  assert.equal(restored.snapshotVersion, market.snapshotVersion);
  assert.deepEqual(restored.bars, bars);
  assert.equal(restored.native.bounds.last, bars.at(-1).openMs);
  assertOverlays(restored, await mcp('get_viewport_snapshot', { includeBars: false }), false);

  const capture = await verifyCapture(page, trend(160, 180), restored.snapshotVersion);
  const toolbarAudit = await verifyTopbar(page);
  const gridAudit = await verifyGrid(page);
  const snapshotVersion = await verifyStreaming(page, bridgeBars, replay.snapshotVersion);
  const analysisCounts = await verifyAnalysis(page, replay);
  await mcp('exit_replay');
  await waitForLive(page);
  assert.equal(await page.evaluate(() => window.__xss), undefined);

  return {
    assertions: 21, attribution, visibleTradingControls, renderer: ui.renderer,
    snapshotVersion, gaps: direct.meta.gaps, liveBarCount: direct.meta.barCount,
    replayBarCount: replay.barCount, replayLastCloseMs: replay.bars.at(-1).closeMs,
    replayCutoffMs: midBar150Ms, toolbarAudit, sidebarAudit, gridAudit, analysisCounts, ...capture,
    quoteAudit: { live: liveQuotes, replay: replayQuotes },
    symbolDialogAudit: { live: liveSymbol, replay: replaySymbol }, indicatorDialogAudit,
  };
}

const nonLoopbackRequests = [];
const pageErrors = [];
const consoleErrors = [];
const bridgeBars = [];
const summary = { passed: false, nonLoopbackRequests, pageErrors, consoleErrors };
let vite;
let bridge;
let browser;

function auditUrl(raw) {
  const url = new URL(raw);
  if (['about:', 'blob:', 'data:'].includes(url.protocol)) return;
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    nonLoopbackRequests.push(url.origin + url.pathname);
  }
}

try {
  fs.mkdirSync(outDir, { recursive: true });
  vite = await createServer({
    root: appRoot,
    configFile: path.join(appRoot, 'vite.config.ts'),
    server: { host: '127.0.0.1', port: 0, strictPort: false },
    logLevel: 'error',
  });
  await vite.listen();
  const address = vite.httpServer.address();
  assert.equal(address.address, '127.0.0.1');
  const viteOrigin = `http://127.0.0.1:${address.port}`;
  bridge = await createLoopbackBridge({
    marketCore, workbenchHub, host: '127.0.0.1', port: 0, allowedOrigins: [viteOrigin],
  });
  summary.viteOrigin = viteOrigin;
  summary.bridgeUrl = bridge.wsUrl;
  await server.connect(serverSide);
  await client.connect(clientSide);

  browser = await chromium.launch({
    ...(chromePath ? { executablePath: chromePath } : {}),
    headless: true,
    args: [
      '--use-gl=angle', '--use-angle=metal', '--enable-webgl', '--ignore-gpu-blocklist', '--no-sandbox',
    ],
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  context.on('request', request => auditUrl(request.url()));
  page.on('websocket', socket => {
    auditUrl(socket.url());
    if (!socket.url().startsWith(bridge.wsUrl + '?')) return;
    socket.on('framereceived', ({ payload }) => {
      const frame = JSON.parse(payload.toString());
      if (frame.type === 'stream_event' && frame.event.type === 'live_bar') {
        bridgeBars.push({ snapshotVersion: frame.event.meta.snapshotVersion, close: frame.event.bar.close });
      }
    });
  });
  page.on('pageerror', err => pageErrors.push(String(err)));
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  Object.assign(summary, await verify(page, viteOrigin, bridge, bridgeBars));
  // 21. Treat browser egress, console errors and uncaught exceptions as hard failures.
  assert.deepEqual(nonLoopbackRequests, [], 'Detected non-loopback browser requests');
  assert.deepEqual(pageErrors, [], 'Uncaught browser errors');
  assert.deepEqual(consoleErrors, [], 'Browser console errors');
  summary.passed = true;
} catch (err) {
  summary.error = err.stack ?? String(err);
  process.exitCode = 1;
} finally {
  await Promise.allSettled([browser?.close(), client.close(), server.close(), bridge?.close()]);
  await Promise.allSettled([marketCore.close(), vite?.close()]);
  const json = JSON.stringify(summary, null, 2);
  const report = bridge ? json.replaceAll(bridge.token, '[redacted]') : json;
  fs.writeFileSync(path.join(outDir, 'e2e-report.json'), report + '\n');
  console.log(report);
}
