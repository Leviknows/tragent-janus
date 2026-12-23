# tragent-janus

**AI-First open-source financial chart workbench & versioned market/indicator snapshot engine.**

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![CI](https://github.com/Leviknows/tragent-janus/actions/workflows/ci.yml/badge.svg)
![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-green.svg)
![MCP Tools: 14](https://img.shields.io/badge/MCP_tools-14_(7R_%2F_7W)-786de1.svg)
![Zero Trading](https://img.shields.io/badge/trading_execution-none-emerald.svg)

Gives humans a fast, local-first charting, multi-chart grid, drawing, and bar-replay workbench powered by `@tradecanvas/chart` (zero watermark, `zh-CN` native toolbar), and gives AI agents **100% same-source, same-version** bars, canonical indicators, headless SMC/pattern analysis, collaborative drawings, screenshots, and hard anti-lookahead replay over standard MCP.

![tragent-janus single native toolbar with live Binance BTCUSDT 1h stream and SMC/pattern dock](./docs/images/workbench-live.png)

## Why tragent-janus?

1. **Single-Source SHA-256 Snapshot Parity** — Both the chart and AI MCP read from the same headless local `market-core` service. Every bar window includes explicit `closed`, `closeMs`, `gaps`, `asOfMs`, and an immutable 64-hex SHA-256 `snapshotVersion`. The browser never connects directly to Binance or OKX (enforced at the browser kernel level via CSP `connect-src 'self' ws://127.0.0.1:*`).
2. **Hard Anti-Lookahead Replay** — `replay_to(as_of_ms)` truncates bars strictly to closed candles (`closeMs <= asOfMs`) across REST, WS, canonical indicators, structure analysis, drawings, and event marks, while suppressing live ticks, watchlist quotes, compare series, and cached `symbolInfo` panels.
3. **Headless SMC & Pattern Analysis** — `get_market_analysis` runs 5 pure-function detectors from `@tradecanvas/core` on the exact snapshot version (`candle_patterns` / 64 candlestick patterns, `fair_value_gaps`, `order_blocks`, `divergences`, `session_volume_profiles`), with matching visual overlays on the chart.
4. **Human–AI Canvas Safety & Privacy** — Drawings carry `author: 'owner' | 'agent' | 'mcp'`, `private`, and `untrustedText` metadata. Private owner sketches never leak to MCP, `capture_chart`, or secondary grid cells. Local bridges bind strictly to `127.0.0.1` with DNS-rebinding Host/Origin checks and constant-time SHA-256 token verification.
5. **Zero Trading Execution & Engine-Agnostic Protocol** — No order placement, matching, position ledger, or exchange API secrets. `@tragent-janus/protocol` depends only on `zod`, making it straightforward to mount `tragent-janus` as the sensory shell for any trading agent or add alternative chart engines (e.g., Lightweight Charts v5).

| Multi-Chart Grid (`1x1` – `3x3`, Synced Crosshair/Time) | Hard Anti-Lookahead Replay (`closeMs <= asOfMs`) |
| :---: | :---: |
| ![Multi-chart grid](./docs/images/workbench-grid.png) | ![Anti-lookahead replay](./docs/images/workbench-replay.png) |

## 30-Second Quickstart

### 1. Live Preview (Human Workbench + Local Bridge)

```bash
pnpm install
pnpm build
pnpm dev
```

`pnpm dev` starts `market-core`, the `127.0.0.1` loopback bridge, and Vite on `http://127.0.0.1:5179`, printing a pre-paired `PREVIEW_URL` with live Binance/OKX streaming, canonical `J·VEGAS` + `J·RSI 14`, watchlist, 7 UI presets, and SMC/pattern analysis.

For the sibling **Vela Edition** (`@luxalgo/vela`, Apache-2.0, WebGL2 engine, native right icon sidebar, dual-pane symbol search, and unified three-column indicator library):

```bash
pnpm dev:vela
```

Open the printed `PREVIEW_URL` to pair the Vela workbench with the local bridge. Keep the token private. Opening the bare `WORKBENCH_URL` instead starts a deterministic offline demo. The default Vela port is 5181.

| Vela control | What you can do |
|---|---|
| 行情 Hub | Filter and sort markets or favorites, inspect 24-hour breadth and an equal-weight heatmap, and compare up to four instruments over 7, 30 or 90 closed UTC days. Use the arrow keys in search and Enter to switch the primary chart. |
| 品种搜索 | Enter a complete pair such as `NEARUSDT`. Bridge search returns candidates. A successful candle read adds a new pair to the recent list. |
| 价格提醒 | Monitor upward, downward or two-way crossings while the paired page is open. Alerts are local, one-shot and sample-based. A gap over 15 seconds resets the crossing baseline. |
| 盘口深度 | Inspect 5, 10 or 20 levels per side, the spread, cumulative sizes and a ladder. Click a level to copy its price. |
| 逐笔成交与足迹 | View the latest 25, 50 or 100 public trades and their volume by price, aggressor delta and point of control. This rolling sample can omit trades between polls. |
| TPO 价格分布 | Explore 12, 24 or 48 closed bars in 12, 20 or 32 price bins. Each bar contributes one visit to each bin in its high-low range. Select a letter to inspect that period. |
| 工作区 | Save the primary market, timeframe, indicator inputs, grid layout, sync settings and theme locally. Drawings stay in their own market/timeframe store. |
| 回放 | Rewind or select a UTC cutoff, step by one bar or play at 0.5× to 4×. Every step waits for a bounded snapshot. |

The mobile bar includes the Hub. The **更多** menu contains the panels and replay settings. Only connected sessions use exchange quotes, depth, public trades and price alerts. Replay pauses those feeds and hides live comparisons. The Hub labels synthetic demo prices explicitly. See [Vela data boundaries](./ARCHITECTURE.md#vela-market-tools) for details.

### 2. Connect an AI Agent over stdio MCP

Run the chart shell in one terminal (`pnpm workbench:dev` on `http://127.0.0.1:5179`), and configure your MCP client to launch `tragent-janus-mcp --bridge --bridge-port 47123`. The CLI prints `Janus bridge ...`, `Pairing token: ...`, and a ready-to-open `Workbench URL: http://127.0.0.1:5179/?bridgeUrl=...&token=...` on `stderr` (never polluting stdio `stdout`).

**Claude Code**

```bash
claude mcp add tragent-janus -- node /ABSOLUTE/PATH/TO/tragent-janus/packages/mcp-server/dist/cli.js --bridge --bridge-port 47123
```

**Cursor (`.cursor/mcp.json`)**

```json
{
  "mcpServers": {
    "tragent-janus": {
      "command": "node",
      "args": [
        "/ABSOLUTE/PATH/TO/tragent-janus/packages/mcp-server/dist/cli.js",
        "--bridge",
        "--bridge-port",
        "47123"
      ]
    }
  }
}
```

**Codex (`~/.codex/config.toml`)**

```toml
[mcp_servers.tragent-janus]
command = "node"
args = [
  "/ABSOLUTE/PATH/TO/tragent-janus/packages/mcp-server/dist/cli.js",
  "--bridge",
  "--bridge-port",
  "47123"
]
```

> **Tip**: Set `JANUS_BRIDGE_TOKEN` for a stable pairing token across restarts, `JANUS_WORKBENCH_URL` to change the printed workbench URL, or `JANUS_BRIDGE_ALLOWED_ORIGINS` to override allowed loopback origins (defaults to `http://127.0.0.1:5179` and `http://localhost:5179`).

## MCP Tools (14 Total, Zero Trading)

| Category | Tool | Description |
|---|---|---|
| **Read (7)** | `get_bars` | Fetch a versioned bar snapshot (`closed`, `closeMs`, `gaps`, `snapshotVersion`) |
| | `get_snapshot` | Retrieve an immutable snapshot from the LRU cache by SHA-256 version |
| | `get_indicators` | Compute canonical indicators (`sma`, `ema`, `vegas`, `rsi`, `macd`, `boll`, `atr`, `vwap`) |
| | `inspect_as_of` | Inspect closed bars & canonical indicators at an `asOfMs` cutoff |
| | `get_market_analysis` | Headless SMC & 64 candlestick pattern analysis (`FVG`, `OB`, `divergence`, `SVP`) |
| | `get_viewport_snapshot` | Read active viewport bars, indicators, marks, and non-private drawings |
| | `capture_chart` | Capture a crisp 2× DPR PNG/WebP chart image (hides private owner sketches) |
| **Write (7)** | `set_market` | Switch workbench market, timeframe, and canonical indicators |
| | `draw` | Add an `agent` or `mcp` drawing (`untrustedText: true`) |
| | `update_drawing` | Incrementally patch a public drawing (blocks private owner drawings) |
| | `remove_drawing` | Remove a public drawing by ID |
| | `set_marks` | Push external `priceLines` (`entry`/`stop_loss`/`take_profit`) and event `marks` |
| | `replay_to` | Enter hard anti-lookahead replay at `asOfMs` |
| | `exit_replay` | Exit replay and resume live streaming |

## Monorepo Layout

| Package / App | Role |
|---|---|
| `packages/protocol` | Engine-agnostic Zod v4 schemas (`zod`-only dependency) |
| `packages/market-core` | Headless Binance/OKX REST + ref-counted WS streaming, rate-limit guard, canonical indicators, 5 `@tradecanvas/core` analyzers, 31-symbol catalog |
| `packages/mcp-server` | Standard stdio MCP server (14 tools) + `127.0.0.1` loopback HTTP/WS bridge & stream relay |
| `packages/adapter-tradecanvas` | Thin `@tradecanvas/chart` `ChartWidgetGrid` implementation of `ChartAdapter` |
| `packages/adapter-vela` | Sibling `@luxalgo/vela` (Apache-2.0) `VelaWorkspace` implementation of `ChartAdapter` with `NOTICE`, 100% `zh-CN` overlay, local SVG symbol icons, and optional `ScriptingEngine` hook (zero AGPL `vela-pinets`) |
| `apps/workbench` | Single native TradeCanvas toolbar shell with CSP loopback lock, watchlist, 7 UI presets, and `#janus-external-panel-mount` |
| `apps/workbench-vela` | Sibling Vela shell (`5181`) with CSP loopback lock, native right icon sidebar, dual-pane symbol search, three-column `'indicators'` slot override library, and `#janus-external-panel-mount` |
| `apps/poc-tradecanvas` | Automated 4-gate TradeCanvas PoC harness |
| `apps/poc-vela` | Automated 4-gate Vela PoC harness |

## External Host Integration Slots

`tragent-janus` deliberately contains zero order-execution logic. External trading agents mount via two decoupled seams:

1. **Overlay slot**: push entry / stop-loss / take-profit `priceLines` and grouped event `marks` via `set_marks`.
2. **Panel slot**: mount external chat, review, or strategy UI into `#janus-external-panel-mount` inside the collapsible right-side dock panel.

## Testing & Verification

```bash
pnpm build          # Compile all packages and Vite apps
pnpm typecheck      # Strict TypeScript checks across the monorepo
pnpm test                # Unit & integration tests (Vitest)
pnpm workbench:e2e       # 16-assertion TradeCanvas real Chrome 2x DPR E2E (MCP <-> Bridge <-> Workbench)
pnpm workbench:vela:e2e  # 21-assertion Vela real Chrome 2x DPR E2E (MCP <-> Bridge <-> Workbench)
pnpm mcp:bridge          # Start standalone MCP stdio + loopback bridge on port 47123
```

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — Topology, anti-lookahead contract, indicator parity, and security boundaries
- [CONTRIBUTING.md](./CONTRIBUTING.md) — Development setup, PR checklist, and architectural redlines
- [SECURITY.md](./SECURITY.md) — Threat model, loopback protections, privacy isolation, and reporting

## Acknowledgments

- **[TradeCanvas](https://github.com/bonguynvan/tradecanvas)** (`@tradecanvas/chart` and `@tradecanvas/core`, MIT License) — default charting engine, native toolbar/drawing SVG icons, and pure headless candlestick pattern & SMC detectors.
- **[Vela](https://github.com/LuxAlgo/Vela)** (`@luxalgo/vela`, Apache-2.0 License) — optional sibling WebGL2 charting engine and workspace chrome (attribution preserved in-chart and in [`packages/adapter-vela/NOTICE`](./packages/adapter-vela/NOTICE); no AGPL `@luxalgo/vela-pinets` bundled).
- **[Model Context Protocol SDK](https://github.com/modelcontextprotocol/typescript-sdk)** (`@modelcontextprotocol/sdk`) — stdio MCP server transport and protocol primitives.
- **[Zod](https://github.com/colinhacks/zod)** (`zod`) — runtime schema validation for `@tragent-janus/protocol`.

## License

[MIT](./LICENSE)
