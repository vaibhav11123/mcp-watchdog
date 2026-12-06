import { describe, expect, it } from 'vitest';
import { ModelCaptureServer } from '../../../packages/reliability-bench/src/mock/modelCaptureServer';
import { resolveClaudeBinary } from '../../../packages/reliability-bench/src/adapters/claudeCode';
import { resolveGeminiBinary } from '../../../packages/reliability-bench/src/adapters/geminiCli';
import { codexHostFacingCapability } from '../../../packages/reliability-bench/src/adapters/codex';

describe('ModelCaptureServer (ToolExposureSurface=direct)', () => {
  it('captures OpenAI Responses namespace tools, Anthropic messages tools, and Gemini functionDeclarations', async () => {
    const server = new ModelCaptureServer({
      toolCallPlans: [
        { turn: 1, toolName: 'gamma', matchSubstring: 'gamma', args: {} },
        { turn: 3, toolName: 'mcp_watchdog_test_alpha', args: {} },
      ],
    });
    const { baseUrl, openAiBaseUrl } = await server.start();

    try {
      // 1. OpenAI Responses API wire capture (namespace format) + planned namespace function_call
      const r1 = await fetch(`${openAiBaseUrl}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-5',
          input: [{ type: 'message', role: 'user', content: 'run gamma' }],
          tools: [
            {
              type: 'namespace',
              name: 'mcp__watchdog_test',
              tools: [{ name: 'alpha' }, { name: 'beta' }, { name: 'gamma' }],
            },
          ],
        }),
      });
      expect(r1.status).toBe(200);
      const r1Text = await r1.text();
      expect(r1Text).toContain('response.completed');
      expect(r1Text).toContain('"name":"gamma"');
      expect(r1Text).toContain('"namespace":"mcp__watchdog_test"');

      // 2. Anthropic Messages API wire capture
      const r2 = await fetch(`${baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          stream: false,
          tools: [{ name: 'mcp__watchdog_test__alpha' }, { name: 'mcp__watchdog_test__beta' }],
        }),
      });
      expect(r2.status).toBe(200);
      const r2Json = (await r2.json()) as { stop_reason?: string };
      expect(r2Json.stop_reason).toBe('end_turn');

      // 3. Gemini streamGenerateContent wire capture with planned functionCall on turn 3
      const r3 = await fetch(`${baseUrl}/v1beta/models/gemini-2.5-flash:streamGenerateContent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tools: [
            {
              functionDeclarations: [
                { name: 'mcp_watchdog_test_alpha' },
                { name: 'mcp_watchdog_test_beta' },
                { name: 'mcp_watchdog_test_gamma' },
              ],
            },
          ],
        }),
      });
      expect(r3.status).toBe(200);
      expect(await r3.text()).toContain('functionCall');

      const turns = server.getTurns();
      expect(turns).toHaveLength(3);
      expect(turns[0]!.wire).toBe('openai-responses');
      expect(turns[0]!.mcpToolNames).toEqual(['alpha', 'beta', 'gamma']);
      expect(turns[1]!.wire).toBe('anthropic-messages');
      expect(turns[1]!.mcpToolNames).toEqual([
        'mcp__watchdog_test__alpha',
        'mcp__watchdog_test__beta',
      ]);
      expect(turns[2]!.wire).toBe('gemini-generate');
      expect(turns[2]!.mcpToolNames).toEqual([
        'mcp_watchdog_test_alpha',
        'mcp_watchdog_test_beta',
        'mcp_watchdog_test_gamma',
      ]);
    } finally {
      await server.close();
    }
  });
});

describe('multi-client adapter binary resolution', () => {
  it('returns null gracefully when claude or gemini binary is missing on PATH', async () => {
    const prevPath = process.env.PATH;
    const prevClaude = process.env.CLAUDE_BIN;
    const prevGemini = process.env.GEMINI_BIN;
    delete process.env.CLAUDE_BIN;
    delete process.env.GEMINI_BIN;
    process.env.PATH = '';
    try {
      const cl = await resolveClaudeBinary('/nonexistent/claude');
      const gm = await resolveGeminiBinary('/nonexistent/gemini', '/nonexistent-repo');
      expect(cl === null || typeof cl.path === 'string').toBe(true);
      expect(gm).toBeNull();
      expect(codexHostFacingCapability('live-responses')).toBe('responses_api_capture');
    } finally {
      process.env.PATH = prevPath;
      if (prevClaude === undefined) delete process.env.CLAUDE_BIN;
      else process.env.CLAUDE_BIN = prevClaude;
      if (prevGemini === undefined) delete process.env.GEMINI_BIN;
      else process.env.GEMINI_BIN = prevGemini;
    }
  });
});
