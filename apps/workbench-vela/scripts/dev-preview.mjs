import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { createMarketCore } from '../../../packages/market-core/dist/index.js';
import {
  createLoopbackBridge,
  createWorkbenchHub,
} from '../../../packages/mcp-server/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');

const vite = await createServer({
  root: appRoot,
  configFile: path.join(appRoot, 'vite.config.ts'),
  server: { host: '127.0.0.1', port: 5181, strictPort: false },
});
await vite.listen();
const addr = vite.httpServer?.address();
const vitePort = typeof addr === 'object' && addr ? addr.port : 5181;

const marketCore = createMarketCore();
const workbenchHub = createWorkbenchHub({ marketCore });
const bridge = await createLoopbackBridge({
  marketCore,
  workbenchHub,
  host: '127.0.0.1',
  port: 0,
  allowedOrigins: [`http://127.0.0.1:${vitePort}`, `http://localhost:${vitePort}`],
});

const previewUrl = `http://127.0.0.1:${vitePort}/?preview=1&bridgeUrl=${encodeURIComponent(bridge.wsUrl)}&token=${encodeURIComponent(bridge.token)}`;
console.log(`PREVIEW_URL=${previewUrl}`);
console.log(`WORKBENCH_URL=http://127.0.0.1:${vitePort}/`);
console.log(`BRIDGE_WS=${bridge.wsUrl}`);
console.log(`BRIDGE_HTTP=${bridge.url}`);

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await Promise.allSettled([bridge.close(), vite.close()]);
  await marketCore.close();
  process.exit(0);
}

process.once('SIGINT', () => void shutdown());
// Start vite.close() before Vite's own SIGTERM handler can exit ahead of bridge cleanup.
process.prependOnceListener('SIGTERM', () => void shutdown());
