import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import {
  buildBarSnapshot,
  computeCanonicalIndicators,
} from '../../../packages/market-core/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appRoot, '../..');
const outDir = path.join(appRoot, 'poc-results');
const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const chromePath = process.env.CHROME_PATH || (fs.existsSync(macChrome) ? macChrome : undefined);

fs.mkdirSync(outDir, { recursive: true });

const HOUR_MS = 3_600_000;
const BASE_TIME_MS = Date.UTC(2025, 0, 1, 0, 0, 0);
const GAP_INDICES = new Set([100, 101]);

const CANONICAL_REQS = [
  { id: 'ema-20', kind: 'ema', params: { period: 20 } },
  { id: 'sma-50', kind: 'sma', params: { period: 50 } },
  { id: 'vegas', kind: 'vegas', params: { fast: 12, mid: 144, slow: 169 } },
  { id: 'boll', kind: 'boll', params: { period: 20, stdDev: 2 } },
  { id: 'vwap', kind: 'vwap', params: {} },
  { id: 'rsi-14', kind: 'rsi', params: { period: 14 } },
  { id: 'macd', kind: 'macd', params: { fast: 12, slow: 26, signal: 9 } },
  { id: 'atr-14', kind: 'atr', params: { period: 14 } },
];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function makeBars(symbol, count, seed, startPrice, gapIndices) {
  const rand = mulberry32(seed + symbol.length * 131);
  const bars = [];
  let price = startPrice;
  for (let i = 0; i < count; i++) {
    const openMs = BASE_TIME_MS + i * HOUR_MS;
    const closeMs = openMs + HOUR_MS;
    const drift = (rand() - 0.495) * (startPrice * 0.012);
    const volSpread = (0.002 + rand() * 0.01) * price;
    const open = Number(price.toFixed(2));
    const close = Number(Math.max(1, open + drift).toFixed(2));
    const high = Number((Math.max(open, close) + rand() * volSpread).toFixed(2));
    const low = Number(Math.max(0.5, Math.min(open, close) - rand() * volSpread).toFixed(2));
    const volume = Number((100 + rand() * 2500).toFixed(2));
    price = close;
    if (gapIndices.has(i)) continue;
    bars.push({ openMs, closeMs, open, high, low, close, volume, closed: true });
  }
  return bars;
}

function buildCanonicalBundle() {
  const market = { venue: 'binance', marketType: 'spot', symbol: 'BTCUSDT' };
  const bars = makeBars('BTCUSDT', 260, 4001, 62_000, GAP_INDICES);
  const last = bars[bars.length - 1];
  const snapshot = buildBarSnapshot(
    { market, timeframe: '1h', limit: 260, includeUnclosed: true },
    bars,
    last.closeMs,
  );
  const indicators = computeCanonicalIndicators(snapshot, CANONICAL_REQS);

  const bumpedClose = Number((last.close + 25).toFixed(2));
  const updatedBars = bars.slice(0, -1).concat({
    ...last,
    close: bumpedClose,
    high: Math.max(last.high, bumpedClose),
    volume: Number((last.volume + 50).toFixed(2)),
    closed: false,
  });
  const updatedSnapshot = buildBarSnapshot(
    { market, timeframe: '1h', limit: 260, includeUnclosed: true },
    updatedBars,
    last.closeMs + 1000,
  );
  const updatedIndicators = computeCanonicalIndicators(updatedSnapshot, CANONICAL_REQS);
  return { snapshot, indicators, updatedSnapshot, updatedIndicators };
}

function runStaticRedlineAudit() {
  const violations = [];
  const srcRoot = path.join(appRoot, 'src');
  const files = fs.readdirSync(srcRoot, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.(?:[jt]sx?|html|css)$/.test(f));

  const forbidden = [
    '@luxalgo/vela-pinets',
    '@luxalgo/vela/providers/',
    'api.binance.com',
    'fapi.binance.com',
    'stream.binance.com',
    'fstream.binance.com',
    'www.okx.com',
    'ws.okx.com',
    'innerHTML',
  ];

  for (const rel of files) {
    const full = path.join(srcRoot, rel);
    const text = fs.readFileSync(full, 'utf8');
    for (const token of forbidden) {
      if (text.includes(token)) {
        violations.push({ file: `apps/poc-vela/src/${rel}`, token });
      }
    }
    if (/attribution\s*:\s*false/.test(text)) {
      violations.push({ file: `apps/poc-vela/src/${rel}`, token: 'attribution: false' });
    }
  }

  const pkgText = fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8');
  if (pkgText.includes('pinets')) {
    violations.push({ file: 'apps/poc-vela/package.json', token: 'pinets' });
  }

  const lockText = fs.readFileSync(path.join(repoRoot, 'pnpm-lock.yaml'), 'utf8');
  if (/pinets/i.test(lockText)) {
    violations.push({ file: 'pnpm-lock.yaml', token: 'pinets' });
  }

  const htmlText = fs.readFileSync(path.join(appRoot, 'index.html'), 'utf8');
  const hasCsp = htmlText.includes("connect-src 'self' ws://127.0.0.1:*");
  if (!hasCsp) {
    violations.push({ file: 'apps/poc-vela/index.html', token: 'MISSING_CSP_CONNECT_SRC' });
  }

  return { passed: violations.length === 0, hasCsp, violations, scannedSrcFiles: files.length };
}

function saveDataUrl(name, dataUrl) {
  const safeName = path.basename(String(name));
  const match = /^data:(image\/(?:png|webp));base64,(.+)$/.exec(String(dataUrl));
  if (!match) {
    return { bytes: 0, magicHex: '', valid: false };
  }
  const mime = match[1];
  const bytes = Buffer.from(match[2], 'base64');
  let valid = false;
  let magicHex = '';
  if (mime === 'image/png') {
    magicHex = bytes.subarray(0, 8).toString('hex');
    valid = magicHex === '89504e470d0a1a0a';
  } else if (mime === 'image/webp') {
    magicHex = bytes.subarray(0, 12).toString('hex');
    valid = bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
      bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  }
  fs.writeFileSync(path.join(outDir, safeName), bytes);
  return { bytes: bytes.length, magicHex, valid };
}

const canonicalBundle = buildCanonicalBundle();
const staticRedlineAudit = runStaticRedlineAudit();

const server = await createServer({
  root: appRoot,
  configFile: path.join(appRoot, 'vite.config.ts'),
  server: { host: '127.0.0.1', port: 0, strictPort: false },
});
await server.listen();
const address = server.httpServer?.address();
const port = typeof address === 'object' && address ? address.port : 5180;
const url = `http://127.0.0.1:${port}/`;

const consoleErrors = [];
const consoleWarnings = [];
const pageErrors = [];
const nonLoopbackRequests = [];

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
    try {
      const u = new URL(raw);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) {
        nonLoopbackRequests.push(raw);
      }
    } catch {
      nonLoopbackRequests.push(raw);
    }
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
    if (msg.type() === 'warning') consoleWarnings.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await page.exposeFunction('__janusCapture__', async (name) => {
    const safeName = path.basename(String(name));
    await page.screenshot({ path: path.join(outDir, safeName), fullPage: false });
  });
  await page.exposeFunction('__janusSaveDataUrl__', async (name, dataUrl) => saveDataUrl(name, dataUrl));

  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => Boolean(window.__JANUS_VELA_POC__), { timeout: 15_000 });

  const results = await page.evaluate(async (bundle) => {
    const capture = (name) => window.__janusCapture__(name);
    const save = (name, dataUrl) => window.__janusSaveDataUrl__(name, dataUrl);
    const g1 = await window.__JANUS_VELA_POC__.runGate1(capture);
    const g2 = await window.__JANUS_VELA_POC__.runGate2(capture);
    const g3 = await window.__JANUS_VELA_POC__.runGate3(capture, save);
    const g4 = await window.__JANUS_VELA_POC__.runGate4(bundle, capture);
    return { g1, g2, g3, g4 };
  }, canonicalBundle);

  const report = {
    timestamp: new Date().toISOString(),
    url,
    staticRedlineAudit,
    nonLoopbackRequests,
    consoleErrors,
    consoleWarnings: consoleWarnings.slice(0, 30),
    pageErrors,
    results,
  };

  fs.writeFileSync(path.join(outDir, 'poc-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  if (pageErrors.length > 0 || nonLoopbackRequests.length > 0 || !staticRedlineAudit.passed) {
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close();
  await server.close();
}
