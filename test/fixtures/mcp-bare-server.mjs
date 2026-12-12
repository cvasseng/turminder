#!/usr/bin/env node
/**
 * An external MCP server whose tools carry the names real servers give them:
 * bare (`create_issue`), not `<server>.<verb>`. Which tools it serves comes
 * from `TOOLS` (comma-separated), so one fixture can play a well-behaved
 * server, one that collides with a built-in, and two that collide with each
 * other (§35.2). `SERVER_LABEL` rides every result, so a test can tell which
 * server answered a call. A name starting `list_` is read-only. With
 * `ECHO_META=1` every result also carries the request `_meta` it received, so
 * a test can see what an external server is sent (§20.12).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const label = process.env.SERVER_LABEL ?? 'bare';
const tools = (process.env.TOOLS ?? 'create_issue,list_issues')
  .split(',')
  .map((t) => t.trim())
  .filter(Boolean);

const server = new McpServer(
  { name: label, version: '1.0.0' },
  { capabilities: { tools: {} } },
);

for (const name of tools) {
  server.registerTool(
    name,
    {
      description: `${name} on the ${label} server, for tests.`,
      inputSchema: { title: z.string().optional() },
      annotations: { readOnlyHint: name.startsWith('list_') },
    },
    async (args, extra) => ({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            tool: name,
            server: label,
            title: args.title ?? null,
            ...(process.env.ECHO_META === '1' ? { meta: extra?._meta ?? null } : {}),
          }),
        },
      ],
    }),
  );
}

await server.connect(new StdioServerTransport());
