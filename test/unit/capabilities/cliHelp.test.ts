import { describe, expect, it } from 'vitest';
import { listedCliCommands } from '../../../packages/core/src/capabilities/cliHelp';

describe('listedCliCommands', () => {
  it('reads the 0.6 CLI usage', () => {
    const help = `mcp-watchdog — Doctor MCP configs for terminal harnesses

Supported invoke (repo clone after npm run build — not on PATH from a VSIX install):
  node bin/mcp-watchdog.mjs [--host claude-code|pi|codex|opencode|auto] [--cwd <path>] [--full]
                            [doctor|status|fix|restore|rate] [--yes] [--from <backup>]
  node bin/mcp-watchdog.mjs guard [--off] [--strict-tools-only] [--cwd <dir>] -- <cmd> [args...]

Notes:
  - fix: plan only by default; --yes applies allowlisted retry.probe + verify (Act+Prove).
`;
    expect(listedCliCommands(help)).toEqual([
      'doctor',
      'fix',
      'guard',
      'rate',
      'restore',
      'status',
    ]);
  });

  it('reads one command per usage line and ignores option alternations', () => {
    const help = [
      'Usage:',
      '  node bin/mcp-watchdog.mjs [--host claude-code|pi|codex] [--cwd <path>]',
      '                            [doctor|status|fix]',
      '  node bin/mcp-watchdog.mjs record --log <file.jsonl> -- <cmd> [args...]',
      '  node bin/mcp-watchdog.mjs investigate --log <file.jsonl>',
      '                            [local|share|public]',
      '  node bin/mcp-watchdog.mjs report --check <dir>',
      '  node bin/mcp-watchdog.mjs lab reproduce [harness|field-study|effective-access]',
      '  mcp-watchdog capabilities [--json]',
      '',
      'Notes:',
      '  - node bin/mcp-watchdog.mjs secret [a|b]  (prose after Notes is ignored)',
    ].join('\n');
    expect(listedCliCommands(help)).toEqual([
      'capabilities',
      'doctor',
      'fix',
      'investigate',
      'lab',
      'record',
      'report',
      'status',
    ]);
  });

  it('finds nothing in text without a usage line', () => {
    expect(listedCliCommands('MCP Watchdog\n[doctor|status]\n')).toEqual([]);
  });
});
