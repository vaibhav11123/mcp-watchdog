import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ModelCaptureServer } from '../../../packages/reliability-bench/src/mock/modelCaptureServer';
import { resolveHostTool } from '../../../packages/reliability-bench/src/swarm/hostTools';

const CAPTURE_MODULE = path.resolve(
  __dirname,
  '../../../packages/reliability-bench/src/mock/modelCaptureServer.ts',
);
const HOST_MODULE = path.resolve(
  __dirname,
  '../../../packages/reliability-bench/src/swarm/hostTools.ts',
);

async function postJson(url: string, body: unknown): Promise<string> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  return response.text();
}

describe('swarm host-tool resolution', () => {
  it('still forces gamma through the existing MCP hint path', async () => {
    const server = new ModelCaptureServer({
      toolCallPlans: [{ turn: 1, toolName: 'gamma', matchSubstring: 'gamma', args: {} }],
    });
    const { openAiBaseUrl } = await server.start();
    try {
      const text = await postJson(`${openAiBaseUrl}/responses`, {
        model: 'gpt-5',
        input: [{ type: 'message', role: 'user', content: 'run gamma' }],
        tools: [
          {
            type: 'namespace',
            name: 'mcp__watchdog_test',
            tools: [{ name: 'alpha' }, { name: 'beta' }, { name: 'gamma' }],
          },
        ],
      });
      expect(text).toContain('"name":"gamma"');
      expect(server.getTurns()[0]!.mcpToolNames).toEqual(['alpha', 'beta', 'gamma']);
    } finally {
      await server.close();
    }
  });

  it('forces Agent, spawn_agent, or Acyclic spawn when offered', async () => {
    const cases: Array<{
      toolName: string;
      wire: 'openai' | 'anthropic' | 'gemini';
    }> = [
      { toolName: 'Agent', wire: 'anthropic' },
      { toolName: 'spawn_agent', wire: 'openai' },
      { toolName: 'spawn', wire: 'gemini' },
    ];

    for (const row of cases) {
      const server = new ModelCaptureServer({
        toolCallPlans: [{ turn: 1, toolName: row.toolName, args: { task: 'probe' } }],
      });
      const started = await server.start();
      try {
        let text = '';
        if (row.wire === 'openai') {
          text = await postJson(`${started.openAiBaseUrl}/responses`, {
            model: 'gpt-5',
            input: [{ type: 'message', role: 'user', content: 'delegate' }],
            tools: [{ type: 'function', name: row.toolName }],
          });
        } else if (row.wire === 'anthropic') {
          text = await postJson(`${started.baseUrl}/v1/messages`, {
            model: 'claude-sonnet-4-6',
            stream: false,
            tools: [{ name: row.toolName }],
          });
        } else {
          text = await postJson(
            `${started.baseUrl}/v1beta/models/gemini-2.5-flash:streamGenerateContent`,
            {
              tools: [{ functionDeclarations: [{ name: row.toolName }] }],
            },
          );
        }
        expect(text).toContain(row.toolName);
        expect(server.getTurns()[0]!.plannedResolution).toBe('forced');
        expect(server.getTurns()[0]!.toolNames).toContain(row.toolName);
        expect(server.getTurns()[0]!.mcpToolNames).not.toContain(row.toolName);
      } finally {
        await server.close();
      }
    }
  });

  it('treats an absent host tool as inconclusive', async () => {
    expect(resolveHostTool(['gamma'], 'spawn_agent')).toEqual({
      status: 'inconclusive',
      reason: 'host tool spawn_agent is absent',
    });
    expect(resolveHostTool(['Agent'], 'Agent')).toEqual({ status: 'forced', name: 'Agent' });

    const server = new ModelCaptureServer({
      toolCallPlans: [{ turn: 1, toolName: 'spawn_agent', args: {} }],
    });
    const { openAiBaseUrl } = await server.start();
    try {
      const text = await postJson(`${openAiBaseUrl}/responses`, {
        model: 'gpt-5',
        input: [{ type: 'message', role: 'user', content: 'delegate' }],
        tools: [
          {
            type: 'namespace',
            name: 'mcp__watchdog_test',
            tools: [{ name: 'gamma' }],
          },
        ],
      });
      expect(text).not.toContain('"name":"spawn_agent"');
      expect(server.getTurns()[0]!.plannedResolution).toBe('inconclusive');
    } finally {
      await server.close();
    }
  });

  it('keeps host-tool resolution importable without the vscode module', () => {
    for (const file of [CAPTURE_MODULE, HOST_MODULE]) {
      const source = fs.readFileSync(file, 'utf8');
      expect(source).not.toMatch(/from ['"]vscode['"]/);
      expect(source).not.toMatch(/require\(['"]vscode['"]\)/);
    }
  });
});
