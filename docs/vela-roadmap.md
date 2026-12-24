# Vela collaboration follow-up

Baseline: `5f28072`. All work stays on `feat/vela-collaboration`. Keep Janus visual tokens, native Vela controls, both existing engines, and the no-execution boundary for trading. The coordinator owns integration, the protocol and the browser acceptance checks. An independent reviewer gates the design and audits the result.

## Milestones and acceptance

1. P0. Bind review operations to an expiring question, chart identity and replay clock. Refuse stale writes, protect owner drawings and keep historical analysis time-bounded. Add an opt-in local assistant channel with streamed progress, cancellation, recovery and conversation switching. Keep ordinary MCP pairing available.
2. P1. Capture the chosen grid cell, time selection, multiple drawing references, displayed indicators and market panels. Let the owner preview, apply, hide, convert, trace and undo analysis layers. Extend the optional Pine editor with user-controlled diagnostics, diffs, versions, library, multiple studies, series and strategy inspection. Test every boundary with fixtures.
3. P1 parity. Complete dynamic exchange discovery, whole-list multi-field research, distribution, instrument details, market history and sidebar actions. Finish workspace persistence, price actions, bounded projections and trigger history.
4. P2. Add conditional review, watchlist scanning, timeframe comparison, daily summary and versioned opinions with follow-up outcomes. Polish mobile sheets, keyboard support, settings previews and indicators without replacing the shell.
5. Validate by running the full build, strict types, unit/integration suites, optional worker checks, CI boundaries and in-app browser smoke flows. Recheck privacy, older clients, the offline demo, user control of scripts and cross-market races before committing locally. Document runtime requirements and any uncovered cases.

## Acceptance notes

- [Chart review and provider setup](./vela-collaboration.md), [Pine execution and evidence](./pine.md) and [research desk](./vela-research.md) cover the user flows and opt-in controls.
- The in-app browser check used a real paired bridge, MCP client and Vela renderer with fixture candles and a local test stream. The client saw native indicator groups, TPO, book depth and footprint. Main and secondary reviews returned previews. An accepted owner edit changed the displayed text and restored the original. Live draft text disappeared on rewind. The Pine worker ran an EMA and a simulated moving-average crossover together and produced series and trade evidence.
- Narrow-screen checks covered the 390-pixel Hub and symbol sheets, drag dismissal and focus return. Market listings and data boundaries have offline tests. A production exchange connection, external desktop assistants, separate popup windows, OS notifications and standalone Chrome runners were outside this check.
- Secondary analysis layers live with the originating chart instance. Primary drawing documents are persisted separately from chat history and workspaces. The installed Vela workspace API may preserve current starred intervals when a preset contains an empty list. They can still be deselected individually.
