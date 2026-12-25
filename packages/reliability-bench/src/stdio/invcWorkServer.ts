/**
 * Investigation C work server. Completes one unit of work and appends a log line.
 *
 * Env:
 *   INVC_WORKER_ID   worker id written into the completion line
 *   INVC_WORK_LOG    append-only completion log
 *   INVC_TRANSPORT   stdio (default) or http
 *   INVC_PORT        HTTP port when transport is http
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const workerId = process.env.INVC_WORKER_ID ?? '';
const workLog = process.env.INVC_WORK_LOG ?? '';
if (workerId === '' || workLog === '') {
  process.stderr.write('INVC_WORKER_ID and INVC_WORK_LOG are required\n');
  process.exit(2);
}

function createWorkServer(id: string, logPath: string): Server {
  const server = new Server(
    { name: 'invc-work', version: '0.6.1' },
    { capabilities: { tools: { listChanged: false } } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'work',
        description: 'complete one unit of work',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== 'work') {
      return {
        isError: true,
        content: [{ type: 'text', text: `unknown tool ${request.params.name}` }],
      };
    }
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `${id}\n`);
    return { content: [{ type: 'text', text: `ok:${id}` }] };
  });
  return server;
}

async function main(): Promise<void> {
  if (process.env.INVC_TRANSPORT === 'http') {
    const port = Number(process.env.INVC_PORT ?? '0');
    const httpServer = http.createServer((request, response) => {
      void (async () => {
        const server = createWorkServer(workerId, workLog);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        await server.connect(transport);
        const chunks: Buffer[] = [];
        for await (const chunk of request) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw.trim() === '' ? undefined : (JSON.parse(raw) as unknown);
        await transport.handleRequest(request, response, parsed);
      })().catch((error: unknown) => {
        if (!response.headersSent) {
          response.writeHead(500).end(String(error));
        }
      });
    });
    await new Promise<void>((resolve) => {
      httpServer.listen(port, '127.0.0.1', () => resolve());
    });
    const address = httpServer.address();
    const bound = address && typeof address === 'object' ? address.port : port;
    process.stdout.write(`${JSON.stringify({ port: bound })}\n`);
    return;
  }
  await createWorkServer(workerId, workLog).connect(new StdioServerTransport());
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
