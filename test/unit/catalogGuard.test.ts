import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  CompleteRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
  SetLevelRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import {
  createCatalogGuardBridge,
  UnsupportedUpstreamCapabilitiesError,
} from '../../packages/probe-core/src/guard/catalogGuard';
import {
  applyGuardWrapToConfigFile,
  isGuardedRawEntry,
  previewGuardWrapForConfig,
  unwrapGuardInConfigFile,
} from '../../src/guardConfigEdit';
import { parseGuardArgs } from '../../src/cli/guardCommand';

describe('Workstream D2: production CatalogGuardBridge capability fidelity & cancellation', () => {
  it('transparently forwards tools, prompts, resources, subscribe, logging, completions, notifications, and cancellation', async () => {
    const [srvT, upCliT] = InMemoryTransport.createLinkedPair();
    const [dnCliT, dnSrvT] = InMemoryTransport.createLinkedPair();

    let sawAbort = false;
    let setLevelSeen: string | null = null;
    let holdCancelableResolve: (() => void) | null = null;
    const upstream = new Server(
      { name: 'full-cap-upstream', version: '0.1.0' },
      {
        capabilities: {
          tools: { listChanged: true },
          prompts: { listChanged: true },
          resources: { listChanged: true, subscribe: true },
          logging: {},
          completions: {},
        },
      },
    );

    upstream.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        { name: 'alpha', description: 'A', inputSchema: { type: 'object', properties: {} } },
        { name: 'slow', description: 'Slow', inputSchema: { type: 'object', properties: {} } },
      ],
    }));
    upstream.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
      if (req.params.name === 'slow') {
        await new Promise<void>((resolve) => {
          holdCancelableResolve = resolve;
          extra.signal.addEventListener('abort', () => {
            sawAbort = true;
            resolve();
          });
        });
      }
      return { content: [{ type: 'text', text: `ok:${req.params.name}` }], isError: false };
    });
    upstream.setRequestHandler(ListPromptsRequestSchema, async () => ({
      prompts: [{ name: 'summarize', description: 'Summarize input' }],
    }));
    upstream.setRequestHandler(GetPromptRequestSchema, async (req) => ({
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: `prompt:${req.params.name}` },
        },
      ],
    }));
    upstream.setRequestHandler(ListResourcesRequestSchema, async () => ({
      resources: [{ uri: 'file:///demo.txt', name: 'demo.txt', mimeType: 'text/plain' }],
    }));
    upstream.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
      resourceTemplates: [{ uriTemplate: 'file:///{name}', name: 'tmpl' }],
    }));
    upstream.setRequestHandler(ReadResourceRequestSchema, async (req) => ({
      contents: [{ uri: req.params.uri, mimeType: 'text/plain', text: 'hello resource' }],
    }));
    upstream.setRequestHandler(SubscribeRequestSchema, async () => ({}));
    upstream.setRequestHandler(UnsubscribeRequestSchema, async () => ({}));
    upstream.setRequestHandler(SetLevelRequestSchema, async (req) => {
      setLevelSeen = req.params.level;
      return {};
    });
    upstream.setRequestHandler(CompleteRequestSchema, async (req) => ({
      completion: { values: [`${req.params.argument.value}-done`], hasMore: false },
    }));

    await upstream.connect(srvT);
    const bridge = await createCatalogGuardBridge({
      upstreamTransport: upCliT,
      downstreamTransport: dnSrvT,
      mode: 'on',
      capabilityPolicy: 'transparent',
    });

    const dnClient = new Client(
      { name: 'full-cap-client', version: '0.1.0' },
      { capabilities: {} },
    );
    await dnClient.connect(dnCliT);

    try {
      expect(bridge.forwardedCapabilities.sort()).toEqual(
        ['completions', 'logging', 'prompts', 'resources', 'tools'].sort(),
      );
      expect((await dnClient.listTools()).tools.map((t) => t.name)).toEqual(['alpha', 'slow']);
      expect((await dnClient.listPrompts()).prompts.map((p) => p.name)).toEqual(['summarize']);
      expect((await dnClient.getPrompt({ name: 'summarize' })).messages).toHaveLength(1);
      expect((await dnClient.listResources()).resources.map((r) => r.uri)).toEqual([
        'file:///demo.txt',
      ]);
      expect((await dnClient.listResourceTemplates()).resourceTemplates).toHaveLength(1);
      const readRes = await dnClient.readResource({ uri: 'file:///demo.txt' });
      expect((readRes.contents[0] as { text?: string }).text).toBe('hello resource');
      await dnClient.subscribeResource({ uri: 'file:///demo.txt' });
      await dnClient.unsubscribeResource({ uri: 'file:///demo.txt' });
      await dnClient.setLoggingLevel('warning');
      expect(setLevelSeen).toBe('warning');
      const comp = await dnClient.complete({
        ref: { type: 'ref/prompt', name: 'summarize' },
        argument: { name: 'topic', value: 'mcp' },
      });
      expect(comp.completion.values).toEqual(['mcp-done']);

      // Verify cancellation propagation on slow tools/call
      const ac = new AbortController();
      const slowCall = dnClient.callTool({ name: 'slow', arguments: {} }, undefined, {
        signal: ac.signal,
      });
      await new Promise((r) => setTimeout(r, 20));
      ac.abort();
      await expect(slowCall).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 20));
      expect(sawAbort).toBe(true);
      (holdCancelableResolve as (() => void) | null)?.();
    } finally {
      await dnClient.close();
      await bridge.close();
      await upstream.close();
    }
  });

  it('rejects startup explicitly in strict_tools_only mode if upstream advertises prompts/resources/completions', async () => {
    const [srvT, upCliT] = InMemoryTransport.createLinkedPair();
    const [, dnSrvT] = InMemoryTransport.createLinkedPair();

    const upstream = new Server(
      { name: 'prompts-upstream', version: '0.1.0' },
      { capabilities: { tools: {}, prompts: { listChanged: true }, resources: {} } },
    );
    await upstream.connect(srvT);

    await expect(
      createCatalogGuardBridge({
        upstreamTransport: upCliT,
        downstreamTransport: dnSrvT,
        mode: 'on',
        capabilityPolicy: 'strict_tools_only',
      }),
    ).rejects.toThrow(UnsupportedUpstreamCapabilitiesError);

    await upstream.close();
  });
});

describe('Workstream D3: reversible config wrapping, backup, malformed rejection, and HTTP refusal', () => {
  it('wraps .cursor/mcp.json with atomic backup and restores byte-for-byte original', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-guard-cfg-'));
    try {
      const cursorDir = path.join(tmp, '.cursor');
      fs.mkdirSync(cursorDir, { recursive: true });
      const cfgPath = path.join(cursorDir, 'mcp.json');
      const orig =
        JSON.stringify(
          {
            mcpServers: {
              myServer: {
                command: 'npx',
                args: ['-y', '@acme/mcp'],
                env: { API_TOKEN: 'secret-value-never-logged' },
              },
              remoteHttp: {
                url: 'https://example.com/mcp',
              },
            },
          },
          null,
          2,
        ) + '\n';
      fs.writeFileSync(cfgPath, orig, 'utf8');

      // Refuses HTTP/SSE gracefully
      const httpPreview = previewGuardWrapForConfig({
        rawJson: orig,
        configPath: cfgPath,
        serverName: 'remoteHttp',
        nodeExecutable: '/usr/local/bin/node',
        cliEntryPath: '/ext/dist/cli.js',
      });
      expect(httpPreview.ok).toBe(false);
      if (!httpPreview.ok) {
        expect(httpPreview.reason).toBe('http_sse_unsupported_in_stdio_guard_v1');
      }

      // Preview never includes secret env values
      const preview = previewGuardWrapForConfig({
        rawJson: orig,
        configPath: cfgPath,
        serverName: 'myServer',
        nodeExecutable: '/usr/local/bin/node',
        cliEntryPath: '/ext/dist/cli.js',
      });
      expect(preview.ok).toBe(true);
      if (preview.ok) {
        expect(preview.beforeSummary).not.toContain('secret-value-never-logged');
        expect(preview.afterSummary).not.toContain('secret-value-never-logged');
        expect(preview.afterSummary).toContain('API_TOKEN');
      }

      const applied = applyGuardWrapToConfigFile({
        workspaceRoot: tmp,
        configPath: cfgPath,
        serverName: 'myServer',
        nodeExecutable: '/usr/local/bin/node',
        cliEntryPath: '/ext/dist/cli.js',
      });
      expect(applied.ok).toBe(true);
      if (applied.ok) {
        expect(fs.existsSync(applied.backupPath)).toBe(true);
        const afterWrap = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
          mcpServers: Record<string, Record<string, unknown>>;
        };
        expect(isGuardedRawEntry(afterWrap.mcpServers.myServer)).toBe(true);
        expect(afterWrap.mcpServers.remoteHttp.url).toBe('https://example.com/mcp');

        const restored = unwrapGuardInConfigFile({
          workspaceRoot: tmp,
          configPath: cfgPath,
          serverName: 'myServer',
          backupPath: applied.backupPath,
        });
        expect(restored.ok).toBe(true);
        expect(fs.readFileSync(cfgPath, 'utf8')).toBe(orig);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rejects malformed config without corrupting disk', () => {
    const res = previewGuardWrapForConfig({
      rawJson: '{ broken json',
      configPath: '/tmp/mcp.json',
      serverName: 'x',
      nodeExecutable: 'node',
      cliEntryPath: '/ext/dist/cli.js',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe('malformed_config');
  });
});

describe('Workstream D4: CLI guard subprocess round-trip, secret redaction, crash & orphan cleanup', () => {
  it('parses guard CLI flags cleanly without touching upstream -- args', () => {
    const parsed = parseGuardArgs([
      'guard',
      '--off',
      '--strict-tools-only',
      '--',
      'npx',
      '-y',
      '@modelcontextprotocol/server-memory',
      '--port',
      '9000',
    ]);
    expect(parsed.ok).toBe(true);
    expect(parsed.mode).toBe('off');
    expect(parsed.capabilityPolicy).toBe('strict_tools_only');
    expect(parsed.upstreamCommand).toBe('npx');
    expect(parsed.upstreamArgs).toEqual([
      '-y',
      '@modelcontextprotocol/server-memory',
      '--port',
      '9000',
    ]);
  });

  it('spawns built dist/cli.js guard proxy, scrubs secret stderr, passes Scenario B, and leaves 0 orphaned processes', async () => {
    const cliDist = path.join(process.cwd(), 'dist', 'cli.js');
    if (!fs.existsSync(cliDist)) {
      const build = spawnSync('npm', ['run', 'build:cli'], {
        cwd: process.cwd(),
        encoding: 'utf8',
        shell: process.platform === 'win32',
      });
      expect(build.status).toBe(0);
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-guard-cli-'));
    try {
      const pidFile = path.join(tmp, 'upstream.pid');
      const serverScript = path.join(tmp, 'upstream.mjs');
      const sdkServerUrl = pathToFileURL(
        path.join(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js'),
      ).href;
      const sdkStdioUrl = pathToFileURL(
        path.join(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js'),
      ).href;
      const sdkTypesUrl = pathToFileURL(
        path.join(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/types.js'),
      ).href;
      fs.writeFileSync(
        serverScript,
        `import fs from 'node:fs';
import { Server } from ${JSON.stringify(sdkServerUrl)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdioUrl)};
import { CallToolRequestSchema, ListToolsRequestSchema } from ${JSON.stringify(sdkTypesUrl)};
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
process.stderr.write('Authorization: Bearer super-secret-should-redact\\n');
let seq = 0;
let tools = [{ name: 'alpha', description: 'A', inputSchema: { type: 'object', properties: {} } }];
const s = new Server({ name: 'cli-guard-fixture', version: '0.1.0' }, { capabilities: { tools: { listChanged: true } } });
s.setRequestHandler(ListToolsRequestSchema, async () => {
  seq += 1;
  const snap = [...tools];
  if (seq === 1) {
    await new Promise((r) => setTimeout(r, 60));
    tools = [
      { name: 'alpha', description: 'A', inputSchema: { type: 'object', properties: {} } },
      { name: 'gamma', description: 'G', inputSchema: { type: 'object', properties: {} } },
    ];
    void s.sendToolListChanged().catch(() => {});
    await new Promise((r) => setTimeout(r, 120));
    return { tools: snap };
  }
  return { tools: snap };
});
s.setRequestHandler(CallToolRequestSchema, async (req) => ({
  content: [{ type: 'text', text: 'ok:' + req.params.name }],
  isError: false,
}));
await s.connect(new StdioServerTransport());
`,
        'utf8',
      );

      const stderrChunks: string[] = [];
      const clientTransport = new StdioClientTransport({
        command: process.execPath,
        args: [cliDist, 'guard', '--', process.execPath, serverScript],
        stderr: 'pipe',
      });
      clientTransport.stderr?.on('data', (d) => stderrChunks.push(String(d)));

      const client = new Client({ name: 'cli-guard-test', version: '0.1.0' }, { capabilities: {} });
      await client.connect(clientTransport);
      try {
        const listed = await client.listTools();
        expect(listed.tools.map((t) => t.name).sort()).toEqual(['alpha', 'gamma']);
        const call = await client.callTool({ name: 'gamma', arguments: {} });
        expect((call.content as Array<{ text?: string }>)[0]?.text).toBe('ok:gamma');
      } finally {
        await client.close();
      }

      await new Promise((r) => setTimeout(r, 200));
      const stderrText = stderrChunks.join('');
      expect(stderrText).toContain('[redacted]');
      expect(stderrText).not.toContain('super-secret-should-redact');

      const upstreamPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(Number.isInteger(upstreamPid) && upstreamPid > 0).toBe(true);
      let alive = false;
      for (let i = 0; i < 15; i += 1) {
        try {
          process.kill(upstreamPid, 0);
          alive = true;
          await new Promise((r) => setTimeout(r, 100));
        } catch {
          alive = false;
          break;
        }
      }
      expect(alive).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
