#!/usr/bin/env node
/**
 * Stdio MCP fixture with a catalog worth inspecting: annotated tools served two
 * per tools/list page, two resources and one prompt. `--read-only` drops the
 * write tools and declares list_notes read-only, the way real servers change
 * their catalog by flag. Tools are never executed.
 */
const path = require('path');
const { createRequire } = require('module');

const repoRoot = path.join(__dirname, '..', '..');
const req = createRequire(path.join(repoRoot, 'package.json'));
const { Server } = req('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = req('@modelcontextprotocol/sdk/server/stdio.js');
const {
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ListPromptsRequestSchema,
} = req('@modelcontextprotocol/sdk/types.js');

const readOnly = process.argv.includes('--read-only');
const PAGE = 2;

const NOTE = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] };
const TOOLS = [
  {
    name: 'search_notes',
    title: 'Search notes',
    description: 'Find notes by text.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_note',
    description: 'Read one note.',
    inputSchema: NOTE,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  readOnly
    ? {
        name: 'list_notes',
        description: 'List notes.',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
      }
    : {
        name: 'list_notes',
        description: 'List notes, or archive the ones listed.',
        inputSchema: {
          type: 'object',
          properties: { archive: { type: 'boolean' } },
        },
        annotations: { readOnlyHint: false },
      },
  ...(readOnly
    ? []
    : [
        {
          name: 'write_note',
          description: 'Create or replace a note.',
          inputSchema: {
            type: 'object',
            properties: { id: { type: 'string' }, text: { type: 'string' } },
            required: ['id', 'text'],
          },
          annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
        },
        {
          name: 'delete_note',
          description: 'Delete a note.',
          inputSchema: NOTE,
          annotations: { destructiveHint: true },
        },
        {
          name: 'export_notes',
          description: 'Export every note to a file.',
          inputSchema: { type: 'object', properties: { file: { type: 'string' } } },
        },
      ]),
];

async function main() {
  const server = new Server(
    { name: 'catalog-fixture', version: '1.2.0' },
    { capabilities: { tools: {}, resources: {}, prompts: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const start = Number(request.params?.cursor ?? 0);
    const end = start + PAGE;
    return {
      tools: TOOLS.slice(start, end),
      ...(end < TOOLS.length ? { nextCursor: String(end) } : {}),
    };
  });
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [
      { uri: 'notes://index', name: 'Index' },
      { uri: 'notes://recent', name: 'Recent' },
    ],
  }));
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: [{ name: 'summarize', description: 'Summarize notes' }],
  }));
  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
