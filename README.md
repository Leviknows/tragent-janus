# tragent-janus

**AI-First financial charting with your choice of TradeCanvas or Vela.**

Janus is an open-source workbench that runs locally. Connect an AI agent through the Model Context Protocol (MCP) to **read your chart annotations**, **draw trendlines and price zones** directly on the chart, and **analyze price action** using the same versioned candles and indicators you see. Annotations you mark private stay hidden from the agent.

![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)
![CI](https://github.com/Leviknows/tragent-janus/actions/workflows/ci.yml/badge.svg)
![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-green.svg)
![MCP Tools: 16](https://img.shields.io/badge/MCP_tools-16_(8R_%2F_8W)-786de1.svg)
![Zero Trading](https://img.shields.io/badge/trading_execution-none-emerald.svg)

[Quickstart](#quickstart) · [Connect an MCP client](#connect-an-mcp-client) · [Try an AI chart review](#try-an-ai-chart-review) · [Shared features](#shared-features) · [Vela market tools](#vela-market-tools) · [MCP tool reference](#mcp-tools-16-total-zero-trading)

| [TradeCanvas](https://github.com/bonguynvan/tradecanvas) · default | [Vela](https://velacharts.dev) |
| --- | --- |
| [![TradeCanvas showing the BTCUSDT hourly chart, VEGAS, RSI and market structure analysis](./docs/images/workbench-tradecanvas.jpg)](./docs/images/workbench-tradecanvas.jpg) | [![Vela showing the same hourly BTCUSDT chart, VEGAS, RSI and ten levels of order book depth](./docs/images/workbench-vela.jpg)](./docs/images/workbench-vela.jpg) |
| **Analyze price action.** Compare symbols, draw on a synchronized grid and review market structure next to the chart. Customize the native Chinese toolbar with seven UI presets. | **Ask about a drawing and try a Pine script.** Review chart questions with your agent, compare markets in the Hub, inspect order flow and save multi-chart workspaces. Script execution uses an [optional local extension](./docs/pine.md). |
| `@tradecanvas/chart` · `pnpm dev` · port `5179` | `@luxalgo/vela` · `pnpm dev:vela` · port `5181` |

The two charts show the same Binance BTCUSDT 1-hour snapshot, down to the closing price, VEGAS lines and RSI value. Click either screenshot to enlarge it.

<details>
<summary>More screenshots · TradeCanvas grid and replay · Vela Market Hub</summary>

| TradeCanvas · synchronized grid | TradeCanvas · bar replay |
| --- | --- |
| [![TradeCanvas multi-chart grid](./docs/images/workbench-grid.png)](./docs/images/workbench-grid.png) | [![TradeCanvas replay with a historical cutoff](./docs/images/workbench-replay.png)](./docs/images/workbench-replay.png) |

| Vela · 24-hour market heatmap | Vela · 30-day return comparison |
| --- | --- |
| [![Vela Market Hub grouped by venue and market type](./docs/images/workbench-vela-hub.jpg)](./docs/images/workbench-vela-hub.jpg) | [![Vela comparing BTC, ETH and SOL returns, drawdowns and correlations](./docs/images/workbench-vela-compare.jpg)](./docs/images/workbench-vela-compare.jpg) |

</details>

## Quickstart

Install Node.js 22 or later and pnpm 11.4.0. Run these commands once from the repository root.

```bash
pnpm install --frozen-lockfile
pnpm build
```

Choose the engine at launch. For a standalone preview, run one command below. To control the chart from an agent, skip the preview and [connect an MCP client](#connect-an-mcp-client).

| Live preview | Run one command | Default page |
| --- | --- | --- |
| TradeCanvas | `pnpm dev` | `http://127.0.0.1:5179` |
| Vela | `pnpm dev:vela` | `http://127.0.0.1:5181` |

Open the printed **`PREVIEW_URL`** for live Binance and OKX data. The bare `WORKBENCH_URL` opens an offline demo. Keep the paired URL private because it contains a token.

## Connect an MCP client

The engines share 14 [MCP tools](#mcp-tools-16-total-zero-trading). Vela supports two additional tools for questions and replies inside the chart. The client launches the Janus server over **stdio**. Its local WebSocket bridge connects the server to your chart.

### 1. Start the chart UI

Stop any standalone preview first. It uses its own bridge. Run **one** UI command below and leave it running. Set `JANUS_WORKBENCH_URL` on the **MCP server process** to match the page Vite serves.

| Engine | UI only | `JANUS_WORKBENCH_URL` |
| --- | --- | --- |
| TradeCanvas | `pnpm workbench:dev` | `http://127.0.0.1:5179` (default) |
| Vela | `pnpm workbench:vela:dev` | `http://127.0.0.1:5181` |

If Vite chooses another port, use its actual origin. Port `47123` in the examples belongs to the bridge and stays the same for either engine.

### 2. Configure one client

Choose one example. Run the Bash commands from the repository root in a second terminal. For JSON or TOML, replace `/ABSOLUTE/PATH/TO/tragent-janus` with your checkout path. To switch engines later, change the UI command and `JANUS_WORKBENCH_URL` together, then restart the MCP server.

<details open>
<summary><strong>Codex</strong> · CLI or <code>~/.codex/config.toml</code></summary>

**TradeCanvas**

```bash
codex mcp add tragent-janus -- \
  node "$PWD/packages/mcp-server/dist/cli.js" --bridge --bridge-port 47123
```

**Vela**

```bash
codex mcp add tragent-janus --env JANUS_WORKBENCH_URL=http://127.0.0.1:5181 -- \
  node "$PWD/packages/mcp-server/dist/cli.js" --bridge --bridge-port 47123
```

For manual configuration, this example targets Vela. Change `5181` to `5179` for TradeCanvas.

```toml
[mcp_servers.tragent-janus]
command = "node"
args = [
  "/ABSOLUTE/PATH/TO/tragent-janus/packages/mcp-server/dist/cli.js",
  "--bridge", "--bridge-port", "47123"
]
env = { JANUS_WORKBENCH_URL = "http://127.0.0.1:5181" }
```

</details>

<details>
<summary><strong>Claude Code</strong> · CLI</summary>

**TradeCanvas**

```bash
claude mcp add tragent-janus -- \
  node "$PWD/packages/mcp-server/dist/cli.js" --bridge --bridge-port 47123
```

**Vela**

```bash
claude mcp add tragent-janus -e JANUS_WORKBENCH_URL=http://127.0.0.1:5181 -- \
  node "$PWD/packages/mcp-server/dist/cli.js" --bridge --bridge-port 47123
```

</details>

<details>
<summary><strong>Cursor</strong> · <code>.cursor/mcp.json</code></summary>

This example targets Vela. Change `5181` to `5179` for TradeCanvas.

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
      ],
      "env": {
        "JANUS_WORKBENCH_URL": "http://127.0.0.1:5181"
      }
    }
  }
}
```

</details>

### 3. Pair the page and verify the connection

Start or restart the server in your MCP client. Open the **Workbench URL** from the server's stderr log. It includes the bridge address and a private pairing token. If the page is already open, you can also enter the WebSocket address and token in **本机桥连接设置**.

For a quick check, select **回放 → 倒退 12 根** to rewind 12 bars. Send this prompt to your agent.

> Call `get_viewport_snapshot` with `{"includeBars": false}`. Show the market, timeframe, replay cutoff in UTC and first 12 characters of `viewport.snapshotVersion`.

Compare the result with the chart. The version stays fixed while replay is paused. Select **回放 → 退出回放** to resume live data.

<details>
<summary>Pairing and connection settings</summary>

- If the client hides stderr, set a private `JANUS_BRIDGE_TOKEN` in the server environment and pair manually with `ws://127.0.0.1:47123/ws`. Keep the token out of version control.
- By default the bridge accepts the TradeCanvas loopback origins and automatically includes a valid `JANUS_WORKBENCH_URL`. If you set `JANUS_BRIDGE_ALLOWED_ORIGINS`, include the exact UI origin in that comma-separated list.
- Each bridge controls the most recently paired page. To control both engines at once, give each server its own MCP name, bridge port and workbench URL. Pair each page with its corresponding bridge.

</details>

## Try an AI chart review

After [pairing either workbench](#connect-an-mcp-client), draw a horizontal line at a support level on the primary chart. Leave the line non-private and ask your agent to review it.

> Read the support line I drew and tell me its exact price. Among the last 50 completed candles, find the first one that closed below that line. Mark it with a vertical line and compare its volume with the previous candle’s. If none closed below support, leave the chart unchanged.

The agent reads your notes and the time and price coordinates of your drawings with `get_viewport_snapshot`. It can pass `viewport.snapshotVersion` to `get_indicators` or `get_market_analysis` to analyze the same candles, then call `draw` to mark its findings on your chart.

### Ask from Vela

Select **问 AI** on one or more visible drawings. In **图表问答**, add a candle range, other timeframes, an image or Pine results. Publish to your paired MCP client or [configure direct chat](./docs/vela-collaboration.md) with Codex, Claude Code or a compatible local model. Review proposed annotations on the chart, approve changes to your own lines individually and undo a group later.

Open [研究与跟踪](./docs/vela-research.md) to scan the watchlist across three timeframes, generate a daily summary or track a thesis and its invalidation conditions. You can authorize one automatic follow-up when a rule fires.

### Run a Pine script in Vela

Open **Pine 编辑器** to edit scripts and save local versions. For execution, first review the [extension requirements and limits](./docs/pine.md), then run `pnpm pine:install` once from the repository root. Choose the EMA example or the simulated moving-average strategy and press **运行**. Compare drafts side by side, roll back changes, mount multiple studies and inspect historical plots or simulated trades. You decide which results to share and when to run code.

## Shared features

- **Versioned data.** Both adapters use `market-core` for Binance and OKX bars, canonical indicators and market structure analysis. Each snapshot records `closed`, `closeMs`, `gaps`, `asOfMs` and a SHA-256 `snapshotVersion`. The browser talks to the local bridge. Node handles exchange connections.
- **Replay.** `replay_to` includes only bars with `closeMs <= asOfMs`. It pauses live updates and hides future drawings and marks. Indicators and analysis use the same cutoff.
- **Market analysis.** `get_market_analysis` uses `@tradecanvas/core` with either chart engine to detect 64 candlestick patterns, fair value gaps, order blocks, divergences and session volume profiles.
- **Drawing privacy.** Owner-private drawings stay out of MCP reads, chart captures and secondary grid cells. You can share public drawings and marks with an agent.
- **No trade execution.** MCP tools read data, control charts and exchange review messages. Janus has no order entry, position ledger or exchange API key fields.

## Vela market tools

| Vela control | What you can do |
|---|---|
| 行情 Hub | Apply multiple filters across your watchlist, inspect volume and 52-week ranges, drill into distributions, edit favorites in batches and open an independent chart with its own UTC cutoff. Compare up to four listings over periods from seven days to a year, including year to date. |
| 品种搜索 | Choose **上市目录** to load available USDT spot and perpetual listings from Binance and OKX, or enter a pair such as `NEARUSDT`. Bridge search returns candidates. A successful candle read adds a new pair to the recent list. |
| 周期 | Search 16 intervals from one minute to one month. Press Enter to switch or Shift + Enter to pin a favorite. Weeks start on Monday at 00:00 UTC. |
| 画线归属与隔离 | Your price drawings follow the same instrument across intervals. Secondary cells keep separate sketches. Use layout sync to mirror public drawings as locked copies. Agent layers, replay annotations and indicator-pane drawings stay on their original interval. |
| 价格提醒 | Right-click the main price axis or select a line to create an alert. Inspect triggered alerts in the local history. Choose the last price, bid/ask midpoint or perpetual mark price. Enable browser notifications if desired. Alerts are local, one-shot and sample-based. A gap over 15 seconds resets the crossing baseline. |
| 盘口深度 | Inspect 5, 10 or 20 levels per side, the spread, cumulative sizes and a ladder. Click a level to copy its price. |
| 逐笔成交与足迹 | View the latest 25, 50 or 100 public trades and their volume by price, aggressor delta and point of control. This rolling sample can omit trades between polls. |
| TPO 价格分布 | Explore 12, 24 or 48 closed bars in 12, 20 or 32 price bins. Each bar contributes one visit to each bin in its high-low range. Select a letter to inspect that period. |
| 指标 | Open starred indicators from the top bar. Save and pin templates in **工作区 → 指标模板** and apply them to the focused cell. Server-calculated indicators run on the primary chart. |
| 工作区 | Save per-cell markets, comparisons, indicators, layout ratios, time zone, favorites, drawing preferences and panels. Pan or zoom the sample chart in **外观**. JSON presets exclude drawings and scripts. |
| 回放 | Pick a closed candle on the active chart, rewind or select a UTC cutoff, step by one bar or play at 0.5× to 4×. Every step waits for a bounded snapshot. |

The mobile bar includes the Hub. The **更多** menu contains the panels and replay settings. Only connected sessions use exchange quotes, depth, public trades and price alerts. Replay pauses those feeds and hides live comparisons. The Hub labels synthetic demo prices explicitly. See [Vela data boundaries](./ARCHITECTURE.md#vela-market-tools) for details.

## MCP Tools (16 Total, Zero Trading)

| Category | Tool | Description |
|---|---|---|
| **Read (8)** | `get_bars` | Fetch a versioned bar snapshot (`closed`, `closeMs`, `gaps`, `snapshotVersion`) |
| | `get_snapshot` | Retrieve an immutable snapshot from the LRU cache by SHA-256 version |
| | `get_indicators` | Compute canonical indicators (`sma`, `ema`, `vegas`, `rsi`, `macd`, `boll`, `atr`, `vwap`) |
| | `inspect_as_of` | Inspect closed bars & canonical indicators at an `asOfMs` cutoff |
| | `get_market_analysis` | Headless SMC & 64 candlestick pattern analysis (`FVG`, `OB`, `divergence`, `SVP`) |
| | `get_viewport_snapshot` | Read bars, indicators, marks and public annotations. Vela omits hidden drawings and accepts `includeInsights` for native readouts, TPO and live order flow |
| | `capture_chart` | Capture a crisp 2× DPR PNG/WebP chart image (hides private owner sketches) |
| | `get_chart_question` | Read one pending Vela question and its frozen context, including any explicit attachments |
| **Write (8)** | `set_market` | Switch workbench market, timeframe, and canonical indicators |
| | `draw` | Add trendlines, price levels, rectangles or notes as `agent` or `mcp` drawings (`untrustedText: true`) |
| | `update_drawing` | Patch an editable drawing. Vela protects owner and review drawings |
| | `remove_drawing` | Remove an editable drawing by ID |
| | `set_marks` | Push external `priceLines` (`entry`/`stop_loss`/`take_profit`) and event `marks` |
| | `replay_to` | Enter hard anti-lookahead replay at `asOfMs` |
| | `exit_replay` | Exit replay and resume live streaming |
| | `reply_to_chart_question` | Reply by ID with optional drawing proposals, owner edits or a Pine draft for review |

## Monorepo Layout

| Package / App | Role |
|---|---|
| `packages/protocol` | Engine-agnostic Zod v4 schemas (`zod`-only dependency) |
| `packages/market-core` | Headless Binance/OKX REST + ref-counted WS streaming, rate-limit guard, canonical indicators, 5 `@tradecanvas/core` analyzers, 31-symbol catalog |
| `packages/mcp-server` | Standard stdio MCP server (16 tools) + `127.0.0.1` loopback HTTP/WS bridge & stream relay |
| `packages/adapter-tradecanvas` | Thin `@tradecanvas/chart` `ChartWidgetGrid` implementation of `ChartAdapter` |
| `packages/adapter-vela` | `@luxalgo/vela` implementation of `ChartAdapter` using `VelaWorkspace`, Chinese localization, local SVG symbol icons and an optional `ScriptingEngine` hook |
| `apps/workbench` | Single native TradeCanvas toolbar shell with CSP loopback lock, watchlist, 7 UI presets, and `#janus-external-panel-mount` |
| `apps/workbench-vela` | Vela workbench with the Market Hub, dual-pane symbol search, three-column indicator library, sidebar tools and `#janus-external-panel-mount` |
| `apps/poc-tradecanvas` | Automated 4-gate TradeCanvas PoC harness |
| `apps/poc-vela` | Automated 4-gate Vela PoC harness |

## External Host Integration Slots

Both workbenches support two ways to display agent output.

1. Use `set_marks` to add entry, stop-loss and take-profit `priceLines` or grouped event `marks` to the chart.
2. Mount a chat, review or strategy interface in `#janus-external-panel-mount` inside the collapsible side panel.

## Testing & Verification

```bash
pnpm build               # Compile all packages and Vite apps
pnpm typecheck           # Strict TypeScript checks across the monorepo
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
- **[Vela](https://github.com/LuxAlgo/Vela)** (`@luxalgo/vela`, Apache-2.0 License) — WebGL2 and Canvas 2D chart rendering, workspace and UI components. Janus preserves the chart attribution and [Vela NOTICE](./packages/adapter-vela/NOTICE) in its default build. The [optional Pine runtime](./docs/pine.md) is installed separately and has its own license.
- **[Model Context Protocol SDK](https://github.com/modelcontextprotocol/typescript-sdk)** (`@modelcontextprotocol/sdk`) — stdio MCP server transport and protocol primitives.
- **[Zod](https://github.com/colinhacks/zod)** (`zod`) — runtime schema validation for `@tragent-janus/protocol`.

## License

[MIT](./LICENSE)
