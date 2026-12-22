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
| `packages/protocol` | Engine-agnostic Zod v4 schemas (`Bar`, `Snapshot`, `IndicatorSpec`, `Analysis`, `Stream`, `DrawingIR`, `ReplayState`, `ChartAdapter`) | **M3 Ready** |
| `apps/poc-tradecanvas` | Interactive & Playwright automated 4-gate PoC harness for `@tradecanvas/chart` | **M0 Ready** |
| `packages/market-core` | Headless Binance/OKX REST + ref-counted WS streaming, canonical indicators, 5 `@tradecanvas/core` structure analyzers, and 31-symbol catalog | **M3 Ready** |
| `packages/mcp-server` | Standard stdio MCP server (14 tools) + `127.0.0.1` loopback HTTP/WS bridge with bar/quote stream relay | **M3 Ready** |
| `packages/adapter-tradecanvas` | Thin `@tradecanvas/chart` `ChartWidgetGrid` implementation of `ChartAdapter` with watchlist, 7 UI presets, and structure overlays | **M3 Ready** |
| `apps/workbench` | Single native TradeCanvas toolbar shell with CSP loopback lock, live stream status, and SMC/pattern dock panel | **M3 Ready** |

## MCP Tools (14 Total, Zero Trading)

- **Read (7)**: `get_bars`, `get_snapshot`, `get_indicators`, `inspect_as_of`, `get_market_analysis`, `get_viewport_snapshot`, `capture_chart`
- **Write (7)**: `set_market`, `draw`, `update_drawing`, `remove_drawing`, `set_marks`, `replay_to`, `exit_replay`

## Quickstart

```bash
pnpm install
pnpm build
pnpm dev            # One-command live preview (market-core + 127.0.0.1 bridge + Vite on http://127.0.0.1:5179)
pnpm typecheck
pnpm test           # 233 unit/integration tests across all packages
pnpm workbench:e2e  # 16-assertion Chrome 2x DPR E2E (MCP <-> Bridge <-> Workbench)
pnpm poc:verify     # Automated 4-gate PoC in local Chrome (2x DPR)
pnpm poc:dev        # Interactive PoC workbench on http://127.0.0.1:5179
pnpm workbench:dev  # Standalone Vite workbench shell on http://127.0.0.1:5179
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for contract and security boundaries.

## License

MIT
