# Contributing to tragent-janus

Thank you for your interest in contributing to **tragent-janus**!

## Prerequisites

- **Node.js** `>= 22.0.0`
- **pnpm** `11.4.0` (enabled via `corepack enable`)
- Google Chrome (only needed for `pnpm workbench:e2e` and `pnpm poc:verify`)

## Development Setup

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
```

To launch the local live preview (`market-core` + `127.0.0.1` bridge + Vite):

```bash
pnpm dev
```

To run the full 16-assertion 2× DPR Chrome E2E suite (uses mocked upstream REST/WS — never hits live exchanges):

```bash
pnpm workbench:e2e
```

## Non-Negotiable Architectural Redlines

Every pull request must preserve these four First Principles:

1. **Single Data Source** — Browser code (`packages/adapter-tradecanvas`, `apps/workbench`) must **never** connect directly to exchanges or import exchange adapters (`BinanceAdapter`, `BybitAdapter`, `KrakenAdapter`, etc.). All data flows through `packages/market-core` → `127.0.0.1` loopback bridge.
2. **Zero Trading Execution** — Do **not** add order placement, matching, position ledgers, API secret fields, or trading MCP tools. Keep all TradeCanvas trading switches `false`.
3. **Engine-Agnostic Protocol** — Shared contracts live in `packages/protocol`, which must depend **only** on `zod`. Use Zod v4 conventions (`z.record(z.string(), ...)` always takes 2 arguments).
4. **Anti-Lookahead, Privacy & XSS Hygiene**:
   - Replay truncation must strictly enforce `closeMs <= asOfMs` and drop live WS/quote updates while active.
   - Owner private sketches (`meta.private: true`) must never leak to MCP reads, `capture_chart`, or secondary grid cells.
   - Never use `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `eval()` in browser source trees.

## Pull Request Checklist

- [ ] `pnpm build && pnpm typecheck && pnpm test` pass cleanly.
- [ ] UI or bridge protocol changes pass `pnpm workbench:e2e`.
- [ ] New MCP tools or HTTP/WS routes include strict Zod schema validation and unit tests.
- [ ] No new dependencies added to `packages/protocol` other than `zod`.
- [ ] CI redline check (`.github/workflows/ci.yml`) is green.

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](./LICENSE).
