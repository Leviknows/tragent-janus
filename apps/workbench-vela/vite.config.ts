import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig, type PreviewServer, type ViteDevServer } from 'vite';

// Local opt-in add-on. Never import it into Vite's dependency graph or copy it
// into a public build. Only this one exact path is served, with no token or I/O API.
function mountWorker({ middlewares }: ViteDevServer | PreviewServer) {
  const file = fileURLToPath(new URL('../../extensions/pine/dist/worker-engine.mjs', import.meta.url));
  middlewares.use(async (req, res, next) => {
    if (req.url?.split('?')[0] !== '/janus-pine.mjs' || !['GET', 'HEAD'].includes(req.method ?? '')) return next();
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Cache-Control', 'no-store');
    try {
      const bytes = await readFile(file);
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      res.end(req.method === 'HEAD' ? undefined : bytes);
    } catch {
      res.writeHead(404).end();
    }
  });
}

export default defineConfig({
  server: { host: '127.0.0.1', port: 5181, strictPort: false },
  plugins: [{ name: 'janus-local-pine', configureServer: mountWorker, configurePreviewServer: mountWorker }],
  build: { target: 'es2023' },
});
