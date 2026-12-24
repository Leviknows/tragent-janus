# Architecture — tragent-janus

## 1. Single-Source-of-Truth Topology

```text
Binance / OKX Public REST & WS
            │
            ▼
  packages/market-core  (Node 22+ headless truth engine)
   - single-flight cache, rate-limit guard (with foreground headroom), gap detection
   - explicit `closed`, `closeMs`, `asOfMs` truncation
   - ref-counted live WS bar streams + watchlist quote polling + 31-symbol catalog
   - pure-function canonical indicators (EMA/SMA/Vegas/RSI/MACD/BOLL/ATR/VWAP)
   - 5 headless structure/SMC analyzers (`candle_patterns`, `fair_value_gaps`, `order_blocks`, `divergences`, `session_volume_profiles`)
   - immutable SHA-256 `snapshotVersion`
            │
            ├──► packages/mcp-server (stdio MCP, 16 tools) ──► AI Agents
            │
            └──► 127.0.0.1 Loopback WS/HTTP Bridge (Host/Origin + Token + stream relay)
                        │
                        ▼
                 apps/workbench       (TradeCanvas shell, single native toolbar + ChartWidgetGrid)
                 apps/workbench-vela  (Vela shell, native topbar + right icon sidebar + grid)
                  └── ChartAdapter (engine-agnostic)
                        ├── packages/adapter-tradecanvas (primary)
                        ├── packages/adapter-vela        (sibling, @luxalgo/vela Apache-2.0)
                        └── packages/adapter-lwc-v5      (future sibling / fallback)
```

Browser code **never** imports exchange adapters or opens direct connections to Binance/OKX.

## 2. Snapshot & Anti-Lookahead Contract

Every bar window conforms to `BarSnapshotSchema` in `@tragent-janus/protocol`:

- `openMs`, `closeMs`, `open`, `high`, `low`, `close`, `volume`, `closed: boolean`
- `gaps: Gap[]` describing missing intervals inside `[fromMs, toMs]`
- `asOfMs: number | null` hard cutoff timestamp for replay / historical inspection
- `snapshotVersion`: lowercase 64-hex SHA-256 digest computed from `canonicalizeSnapshotInput(...)`

When `replay_to(as_of_ms)` is active:
1. `market-core` hard-truncates bars strictly to closed bars with `closeMs <= asOfMs` (both REST and WS use exclusive `closeMs = openMs + timeframeMs`), recomputes canonical indicators, and runs `get_market_analysis` strictly on that truncated snapshot/version.
2. Live bar WS ticks, watchlist quote updates, compare series, and cached `symbolInfo` panels are suppressed/dropped so zero future data can enter the view or cache during replay.
3. `ChartAdapter` applies `filterDrawingsForReplay(drawings, asOfMs)` and `timeMs <= asOfMs` mark filtering so neither future anchor drawings nor future marks render during rewind. In `adapter-vela`, replay bypasses Vela's module-global `sharedBarStore` by passing truncated bars directly via `setMarket({ data })` (preventing cached future-bar leakage) and exits back to the live bridge with `force: true`.
4. `get_viewport_snapshot` returns the exact `snapshotVersion`, visible range, canonical indicator series, and non-private drawings matching the active replay cut.

## 3. Canonical vs. Client-Visual Indicator Parity

- **`canonical`**: Computed exclusively in `market-core` and versioned with `snapshotVersion`. Chart adapters render these sequences verbatim via plugin overlays/panes so visual plots and MCP reads cannot drift (Wilder vs. EMA smoothing, population vs. sample stddev, UTC VWAP anchors).
- **`client_visual`**: Engine-native convenience studies (e.g., TradeCanvas built-in SMC or oscillators, or Vela built-in studies). Clearly tagged as `source: 'client_visual'` and never treated as authoritative MCP readback. In `adapter-vela`, canonical series are rendered via `registerNativeIndicator` using a slot-keyed controller map (`maxAbsDiff = 0`, in-place tick updates, and automatic re-bind across `setMarket` restarts).
- **Optional Scripting Boundary**: `adapter-vela` exposes `registerScriptingEngine(language, factory)`. The [Vela editor](./docs/pine.md) registers an optional worker directly on the primary chart on manual run. The separate `extensions/pine` npm project owns the add-on dependencies. The default pnpm dependency graph and production bundle exclude them. Replay, market changes and disconnection tear down the worker. Script outputs are client-visual and simulations cannot send orders.

## 4. Zero Trading Execution Boundary

`tragent-janus` contains **no** order placement, matching, position accounting, or exchange private key handling. Adapters built on UI libraries with trading widgets (such as TradeCanvas) MUST disable all trading features (`accountPanel`, `orderTicket`, `tradeButtons`, `bracketOrders`, `toolbar.trade`, `menu.*.order`, `menu.*.orderTicket`).

Only two decoupled host slots are exposed:
1. **Overlay slot**: external `priceLines` (`entry`, `stop_loss`, `take_profit`, `liquidation`, `reference`, `custom`) and grouped event `marks`.
2. **Panel slot**: collapsible right-side container (e.g., TradeCanvas `addDockPage`) for mounting AI chat or external host UIs without coupling business logic into the chart engine.

## 5. Engine-Agnostic `ChartAdapter` & `DrawingIR`

All drawing persistence uses `DrawingStoreFileSchema` (`schemaVersion: 1`) keyed by `market` and `timeframe`, with each `DrawingIR` carrying:
- `meta.author`: `'owner' | 'agent' | 'mcp'`
- `meta.private`: owner-only sketch flag filtered out by `filterDrawingsForAgent(...)`
- `meta.untrustedText`: marks free-form text safe for display escaping and prompt-injection hygiene
- `meta.asOfMs`: optional replay creation cutoff

Engine adapters maintain a metadata sidecar when the underlying engine's incremental `updateDrawing` patch does not accept `meta` directly, preventing full `setDrawings` resets from breaking undo/redo stacks.

In `adapter-vela`:
- Private drawings are temporarily masked during public-only `captureImage` via `chart.drawings.setExternalDrag(..., { visible: false })` (hiding both under-candle and over-candle drawings plus price-axis chips, firing 0 drawing events, preserving `canUndo()`), and restored in a `finally` block.
- Native Vela multi-chart drawing sync is always forced off (`sync.set('drawings', false)`) so secondary cells only ever receive mirrored public drawings, retracting immediately if a drawing is toggled `private: true`.
- The default visible bottom-left Vela attribution remains enabled (`attribution` is never set to `false`), and `packages/adapter-vela/NOTICE` preserves the upstream Apache-2.0 attribution.
- Localization overlays `SUPPLEMENTAL_ZH_HANS` (147 keys) onto Vela `0.11.5`'s shipped `zh-Hans` catalog (2,555 keys) via `registerLocale` to reach 100% (`2702/2702`) Simplified Chinese coverage.
- `apps/workbench-vela` enables Vela's native right icon sidebar (`sidebar`: Watchlist, SMC analysis, drawing privacy, AI/status, plus native Object Tree and Data Window), replaces the native indicator picker via the official `'indicators'` slot override (unified three-column library combining 7 canonical indicators with 106 Vela built-ins and local SVG previews), and provides a dual-pane symbol search dialog with local `data:image/svg+xml` coin/venue icons, same-asset sibling venues, and strict live-quote suppression during replay/offline mode.

## 6. Local Security Boundary

- Loopback bridge binds strictly to `127.0.0.1` (never `0.0.0.0`).
- Browser enforces CSP `connect-src 'self' ws://127.0.0.1:*` in `apps/workbench/index.html` and `apps/workbench-vela/index.html` to lock down single-source networking at the browser kernel level.
- Browser code in `apps/workbench-vela` and `packages/adapter-vela` never imports `@luxalgo/vela/providers/*` or exchange hostnames.
- Rejects requests with invalid `Host` or `Origin` headers to prevent DNS rebinding.
- Requires per-session pairing token verified via constant-time SHA-256 digest comparison for HTTP API and WS bridge operations.
- Multi-chart drawing mirroring copies only public drawings to secondary cells; private owner sketches remain strictly isolated from secondary cells, MCP reads, and `capture_chart`.
- Treats drawing text, overlay labels, and mark titles as `untrustedText` (rendered with text nodes / escaping, never `innerHTML`).

## Vela chart questions

The MCP server checks the paired page's `chart_questions` capability before dispatch. The [review panel](./docs/vela-collaboration.md) owns one in-memory question. Only explicit publication exposes the question to `get_chart_question`. The page freezes the displayed snapshot and revalidates the original drawing references for every read and reply. A matching `reply_to_chart_question` consumes the question once. Draft code arrives as text. MCP cannot run it.

Vela advertises `review_guard`. The hub associates the latest MCP read with a specific connection, question, cell, symbol, timeframe, frozen snapshot, replay cutoff and expiry. The page invalidates references on a market transition before waiting for data. Market tools check the active scope before and after asynchronous reads. Scoped drawing suggestions are inert until accepted locally. Direct owner edits and removals are blocked in both the page and the Vela drawing store. A fresh question can replace a prior binding. The owner can explicitly resume ordinary MCP control after the requesting task ends.

Direct chat uses the same question schema. Only the active authenticated workbench socket may select an enabled server-side assistant. The bridge limits duration and message sizes, cancels a job on replacement or disconnect and rejects incomplete replies. Optional chat persistence stores text and short activity records in the browser. The [research desk](./docs/vela-research.md) requires a separate single-use grant for a conditional review.

## Vela market tools

The Vela workbench uses the installed Vela UI kit and workspace extension points. All exchange traffic stays in Node. The browser uses the authenticated loopback bridge and existing CSP. The market tools add no MCP tools or trading actions.

- Demo candles are loaded explicitly as inline snapshots. The chart provider returns no history or secondary market data while disconnected, so simulated rows never populate its live cache. A failed market switch keeps the local replay cutoff even if the retained snapshot was originally live.
- `market-core` validates fixed-host public depth and recent trade responses. The bridge exposes `get_order_book`, `get_recent_trades` and perpetual-only `get_mark_price` as live-only reads. The order book and tape panels poll while visible, reject out-of-date replies and drop data on a market change, replay or disconnect. Binance and OKX spot sizes are base quantities. OKX swap sizes are contracts.
- `quoteFeed.ts` deduplicates catalog, watchlist and alert subscriptions by venue, market type and symbol. It phases subscription starts against the default five-second poll and clears unchanged samples after a minute. A starred listing can receive quotes without first opening its chart. Favorites outside the catalog and active alerts share one additional stream. Large watchlists rotate in bounded pages, so individual rows may refresh less often. Changing stars leaves the catalog and alert feeds running. Line alerts project the original anchors forward without tracking later edits. Midpoint and mark alerts share one in-flight lookup per source and market. A client alert can miss a crossing between samples, during a data gap or while the browser is suspended.
- The listing directory is fetched on demand for supported USDT spot and perpetual markets. The heatmap prefers exchange-reported quote volume. An approximation uses base volume multiplied by last price and is marked separately. Contract counts alone do not enter the calculation.
- `hubFeed.ts` requests closed daily bars on demand, caches per listing and feed mode for one minute and discards delayed responses on reset. Comparison uses common UTC boundaries. Missing closes break the curve and exclude adjacent returns from correlation. Complete paths are required for drawdown.
- TPO reads closed bars from the displayed primary snapshot, including the replay cutoff. Each period spans its high-low range. The 70% value area expands from the most visited bin. The separate trade footprint groups the latest public trade sample by exact price, deduplicating IDs within the sample and replacing the sample at each refresh.
- Named workspaces whitelist configuration fields. Restoring one keeps the current replay cutoff and uses the adapter's public-only drawing sync. Local workspaces contain no pairing tokens, drawing documents or executable scripts.
