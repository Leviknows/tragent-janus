// This artifact stays outside the workspace build, even if installed before pnpm build.
import { build } from 'esbuild';
await build({
  stdin: {
    contents: "export { PineWorkerEngine } from '@luxalgo/vela-pinets';",
    resolveDir: import.meta.dirname,
  },
  platform: 'browser', target: 'es2023', format: 'esm', bundle: true,
  outfile: 'dist/worker-engine.mjs',
  banner: { js: '/*! Optional Vela PineTS worker add-on. AGPL-3.0-only. See extensions/pine/package-lock.json and docs/pine.md. */' },
});
