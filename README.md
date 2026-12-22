# tragent-janus

**AI-First open-source financial chart workbench & versioned market/indicator snapshot engine.** (MIT)

Gives humans a fast, local-first charting, drawing, and bar-replay workbench, and gives AI agents **100% same-source, same-version** `get_bars`, per-bar indicator values, collaborative drawings, and anti-lookahead replay over standard MCP.

## Non-Negotiable First Principles

1. **Single Data Source** — Frontend charts and AI MCP read from the same headless local `market-core` service. Direct exchange WebSocket connections from the browser are forbidden. Every bar window includes explicit `closed`, `closeMs`, `gaps`, `asOfMs`, and an immutable SHA-256 `snapshotVersion`.
2. **Zero Trading Execution** — No order routing, matching, position ledger, or exchange API secret configuration. Only two decoupled UI slots exist: (a) external `priceLines` + `marks` overlays, and (b) a collapsible right-side AI/external panel container.
3. **Engine-Agnostic Protocol + Reuse TradeCanvas** — `@tragent-janus/protocol` defines engine-independent `ChartAdapter` and `DrawingIR` contracts. Primary renderer is `@tradecanvas/chart` (`>=3.17.1`, MIT, zero watermark).
4. **Anti-Lookahead & Loopback Security** — `replay_to(as_of_ms)` hard-truncates bars, canonical indicators, drawings, and MCP reads at the same cutoff. Drawings store `author: 'owner' | 'agent' | 'mcp'`, `private`, and `untrustedText` metadata. Local WS/HTTP bridges bind strictly to `127.0.0.1` with Host/Origin checks and pairing token auth.

## Monorepo Layout & Milestones

| Package / App | Role | Status |
|---|---|---|
| `packages/protocol` | Engine-agnostic Zod v4 schemas (`Bar`, `Snapshot`, `IndicatorSpec`, `DrawingIR`, `ReplayState`, `ChartAdapter`) | **M0 Ready** |
| `apps/poc-tradecanvas` | Interactive & Playwright automated 4-gate PoC harness for `@tradecanvas/chart` | **M0 Ready** |
| `packages/market-core` | Headless Binance/OKX bar & canonical indicator snapshot engine | Planned (M1) |
| `packages/mcp-server` | Standard stdio MCP server + `127.0.0.1` loopback WS/HTTP bridge | Planned (M1) |
| `packages/adapter-tradecanvas` | Thin `@tradecanvas/chart` implementation of `ChartAdapter` | Planned (M2) |
| `apps/workbench` | Minimal Vite offline-capable charting shell | Planned (M2) |

## Quickstart (M0)

```bash
pnpm install
pnpm --filter @tragent-janus/protocol build
pnpm test
pnpm typecheck
pnpm poc:verify   # Automated 4-gate PoC in local Chrome (2x DPR)
pnpm poc:dev      # Interactive PoC workbench on http://127.0.0.1:5179
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for contract and security boundaries.

## License

MIT
