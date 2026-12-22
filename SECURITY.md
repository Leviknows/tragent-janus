# Security Policy

`tragent-janus` is a **local-first, zero-trading** financial charting workbench and MCP snapshot server. It is designed to never hold exchange API keys, trading credentials, or order-execution permissions.

## Security Model & Hard Boundaries

1. **Loopback-Only Networking**
   - The HTTP/WS bridge in `packages/mcp-server` binds strictly to `127.0.0.1` (never `0.0.0.0`).
   - `apps/workbench/index.html` enforces a kernel-level Content Security Policy:
     `connect-src 'self' ws://127.0.0.1:*`
     preventing browser scripts from opening outbound exchange or third-party requests.

2. **DNS-Rebinding & Origin Protection**
   - Every HTTP and WebSocket upgrade request validates the `Host` header (exact single loopback host matching the bound port) and `Origin` header (strict loopback HTTP origin matching the bridge port or configured `allowedOrigins`, defaulting only to `http://127.0.0.1:5179` and `http://localhost:5179`).

3. **Pairing Token Authentication**
   - Every `/api/v1/*` HTTP route and `/ws` upgrade requires a per-session pairing token (`Authorization: Bearer ...`, `X-Janus-Token`, or `?token=` query param during WS handshake).
   - Tokens are compared in constant time via `crypto.timingSafeEqual` over SHA-256 digests.
   - The workbench strips `?token=` from `window.location` immediately after connecting.

4. **Owner Privacy & Prompt-Injection Hygiene**
   - Drawings with `meta.private: true` are strictly owner-only: filtered out of `get_viewport_snapshot`, hidden during public `capture_chart`, blocked from MCP `update_drawing`/`remove_drawing` with `PRIVACY_VIOLATION (403)`, and never mirrored to secondary multi-chart grid cells.
   - External/agent/MCP text (`drawing.text`, overlay labels, mark titles) is marked `untrustedText: true` and rendered exclusively via DOM text nodes (`textContent`), never `innerHTML`.
   - MCP callers can never spoof `caller: 'owner'` or `meta.private: true`.

5. **Zero Secrets / Zero Execution**
   - Only public read-only market endpoints are queried by `packages/market-core`.
   - There are no order-routing tools, position ledgers, or exchange API key storage anywhere in the repository.

## Reporting a Vulnerability

If you discover a security vulnerability (for example: DNS-rebinding bypass, token leak, XSS via drawing/mark text, private sketch exposure, or lookahead leak in `replay_to`), please **do not** open a public issue with exploit details.

Instead, report it privately via GitHub Security Advisories on the repository (or contact the maintainer directly) with:
- A concise description of the issue and affected package/file.
- Minimal reproduction steps or a failing test case.
- Potential impact (e.g., loopback bypass, privacy leak, XSS).

We will acknowledge reports promptly and prioritize fixes for any boundary violation.
