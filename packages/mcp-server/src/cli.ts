#!/usr/bin/env node
import { parseArgs } from 'node:util';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { MarketCoreService } from '@tragent-janus/protocol';
import { createLoopbackBridge, type LoopbackBridge } from './bridge.js';
import { startStdioMcpServer } from './mcp.js';
import { createWorkbenchHub } from './workbenchHub.js';

async function loadMarketCore(): Promise<MarketCoreService> {
  const modName = '@tragent-janus/market-core';
  const mod = await import(modName).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    throw new Error(`Cannot load ${modName}. Build and link the market-core package first.`);
  });
  const create = mod.createMarketCore ?? mod.createMarketCoreService;
  if (typeof create !== 'function') {
    throw new Error(`${modName} must export createMarketCore or createMarketCoreService`);
  }
  return create();
}

function waitForShutdown(server: McpServer) {
  return new Promise<void>(resolve => {
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
    process.stdin.once('end', resolve);
    server.server.onclose = resolve;
  });
}

async function main() {
  const { values } = parseArgs({
    options: { bridge: { type: 'boolean' }, 'bridge-port': { type: 'string' } },
  });
  const enabled = values.bridge || values['bridge-port'] !== undefined
    || process.env.JANUS_BRIDGE_ENABLED === '1';
  const port = values['bridge-port'] ?? process.env.JANUS_BRIDGE_PORT ?? '0';
  if (enabled && (!/^\d+$/.test(port) || Number(port) > 65535)) {
    throw new Error('Bridge port must be an integer between 0 and 65535');
  }

  const marketCore = await loadMarketCore();
  const workbenchHub = createWorkbenchHub({ marketCore });
  let bridge: LoopbackBridge | undefined;
  let server: McpServer | undefined;
  try {
    if (enabled) {
      const allowedOrigins = process.env.JANUS_BRIDGE_ALLOWED_ORIGINS
        ?.split(',')
        .map((origin) => origin.trim())
        .filter(Boolean);
      bridge = await createLoopbackBridge({
        marketCore,
        workbenchHub,
        port: Number(port),
        token: process.env.JANUS_BRIDGE_TOKEN,
        allowedOrigins,
      });
      process.stderr.write(`Janus bridge ${bridge.url} (${bridge.wsUrl})\nPairing token: ${bridge.token}\n`);
    }
    server = await startStdioMcpServer({ marketCore, workbench: workbenchHub });
    await waitForShutdown(server);
  } finally {
    try {
      await Promise.all([server?.close(), bridge?.close()]);
    } finally {
      await marketCore.close?.();
    }
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`Janus MCP server: ${err instanceof Error ? err.message : 'Startup failed'}\n`);
  process.exitCode = 1;
});
