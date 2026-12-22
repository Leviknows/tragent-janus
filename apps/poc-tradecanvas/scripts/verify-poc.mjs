import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const outDir = path.join(appRoot, 'poc-results');
const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const chromePath = process.env.CHROME_PATH || (fs.existsSync(macChrome) ? macChrome : undefined);

fs.mkdirSync(outDir, { recursive: true });

const server = await createServer({
  root: appRoot,
  configFile: path.join(appRoot, 'vite.config.ts'),
  server: { host: '127.0.0.1', port: 0, strictPort: false },
});
await server.listen();
const address = server.httpServer?.address();
const port = typeof address === 'object' && address ? address.port : 5179;
const url = `http://127.0.0.1:${port}/`;

const consoleErrors = [];
const pageErrors = [];
const consoleWarnings = [];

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

  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
    if (msg.type() === 'warning') consoleWarnings.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(String(err)));

  await page.exposeFunction('__janusCapture__', async (name) => {
    const safeName = path.basename(String(name));
    await page.screenshot({ path: path.join(outDir, safeName), fullPage: false });
  });

  await page.goto(url, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => Boolean(window.__JANUS_POC__), { timeout: 15_000 });

  const results = await page.evaluate(async () => {
    const capture = (name) => window.__janusCapture__(name);
    const g1 = await window.__JANUS_POC__.runGate1();
    const g2 = await window.__JANUS_POC__.runGate2();
    const g3 = await window.__JANUS_POC__.runGate3(capture);
    const g4 = await window.__JANUS_POC__.runGate4();
    return { g1, g2, g3, g4 };
  });

  const report = {
    timestamp: new Date().toISOString(),
    url,
    consoleErrors,
    consoleWarnings: consoleWarnings.slice(0, 30),
    pageErrors,
    results,
  };

  fs.writeFileSync(path.join(outDir, 'poc-report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  if (pageErrors.length > 0) {
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close();
  await server.close();
}
