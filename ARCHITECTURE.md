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
            ├──► packages/mcp-server (stdio MCP, 14 tools) ──► AI Agents
            │
            └──► 127.0.0.1 Loopback WS/HTTP Bridge (Host/Origin + Token + stream relay)
                        │
                        ▼
                 apps/workbench (single native toolbar + ChartWidgetGrid)
                  └── ChartAdapter (engine-agnostic)
                        ├── packages/adapter-tradecanvas (primary)
                        └── packages/adapter-lwc-v5 (future sibling / fallback)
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
3. `ChartAdapter` applies `filterDrawingsForReplay(drawings, asOfMs)` and `timeMs <= asOfMs` mark filtering so neither future anchor drawings nor future marks render during rewind.
4. `get_viewport_snapshot` returns the exact `snapshotVersion`, visible range, canonical indicator series, and non-private drawings matching the active replay cut.

## 3. Canonical vs. Client-Visual Indicator Parity

- **`canonical`**: Computed exclusively in `market-core` and versioned with `snapshotVersion`. Chart adapters render these sequences verbatim via plugin overlays/panes so visual plots and MCP reads cannot drift (Wilder vs. EMA smoothing, population vs. sample stddev, UTC VWAP anchors).
- **`client_visual`**: Engine-native convenience studies (e.g., TradeCanvas built-in SMC or oscillators). Clearly tagged as `source: 'client_visual'` and never treated as authoritative MCP readback.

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

## 6. Local Security Boundary

- Loopback bridge binds strictly to `127.0.0.1` (never `0.0.0.0`).
- Browser enforces CSP `connect-src 'self' ws://127.0.0.1:*` in `apps/workbench/index.html` to lock down single-source networking at the browser kernel level.
- Rejects requests with invalid `Host` or `Origin` headers to prevent DNS rebinding.
- Requires per-session pairing token verified via constant-time SHA-256 digest comparison for HTTP API and WS bridge operations.
- Multi-chart drawing mirroring copies only public drawings to secondary cells; private owner sketches remain strictly isolated from secondary cells, MCP reads, and `capture_chart`.
- Treats drawing text, overlay labels, and mark titles as `untrustedText` (rendered with text nodes / escaping, never `innerHTML`).
