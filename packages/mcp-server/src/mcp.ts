import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  GetBarsRequestSchema,
  GetIndicatorsBySnapshotRequestSchema,
  InspectAsOfRequestSchema,
  SnapshotVersionSchema,
  type MarketCoreService,
} from '@tragent-janus/protocol';
import { z } from 'zod';
import { readMarket, SnapshotRequestSchema } from './reads.js';
import { safeJsonError } from './security.js';

export interface JanusMcpServerOptions {
  marketCore: MarketCoreService;
  name?: string;
  version?: string;
}

// The SDK advertises only object schemas in tools/list, even for a union input.
const indicatorInput = GetBarsRequestSchema.partial().extend({
  ...GetIndicatorsBySnapshotRequestSchema.shape,
  snapshotVersion: SnapshotVersionSchema.optional(),
});

const tools = {
  get_bars: {
    description: 'Read a versioned bar snapshot for a market and timeframe.',
    schema: GetBarsRequestSchema,
  },
  get_snapshot: {
    description: 'Look up a saved bar snapshot by its version.',
    schema: SnapshotRequestSchema,
  },
  get_indicators: {
    description: 'Read canonical indicators by snapshotVersion or by market and timeframe.',
    schema: indicatorInput,
  },
  inspect_as_of: {
    description: 'Inspect bars and canonical indicators at an asOfMs cutoff.',
    schema: InspectAsOfRequestSchema,
  },
};

export function createJanusMcpServer({
  marketCore, name = 'tragent-janus-mcp', version = '0.1.0',
}: JanusMcpServerOptions): McpServer {
  const server = new McpServer({ name, version });
  for (const [method, { schema, description }] of Object.entries(tools)) {
    // SDK 1.32 turns pre-handler Zod failures into plain text. Publish the schema
    // for tools/list and let readMarket parse the original arguments inside try.
    const jsonSchema = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
    server.registerTool(method, {
      description,
      inputSchema: z.looseObject({}).meta(jsonSchema),
      annotations: { readOnlyHint: true },
    }, async params => {
      try {
        const data = await readMarket(marketCore, method, params);
        return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
      } catch (err) {
        const text = JSON.stringify(safeJsonError(err).body);
        return { isError: true, content: [{ type: 'text', text }] };
      }
    });
  }
  return server;
}

export async function startStdioMcpServer(options: JanusMcpServerOptions): Promise<McpServer> {
  const server = createJanusMcpServer(options);
  await server.connect(new StdioServerTransport());
  return server;
}
