/**
 * Stdio MCP Catalog Guard Proxy CLI entrypoint.
 * Sits between a real MCP client (Codex, Claude Code, Gemini CLI) and an
 * upstream stdio MCP server.
 *
 * Env:
 *   RELIABILITY_BENCH_UPSTREAM_CMD        — required upstream executable
 *   RELIABILITY_BENCH_UPSTREAM_ARGS_JSON  — JSON array of upstream args
 *   RELIABILITY_BENCH_UPSTREAM_ENV_JSON   — JSON object of upstream extra env
 *   RELIABILITY_BENCH_UPSTREAM_CWD        — upstream working directory
 *   RELIABILITY_BENCH_GUARD_MODE          — 'on' (default) | 'off'
 *   RELIABILITY_BENCH_GUARD_LOG           — optional log file path
 */

import fs from 'node:fs';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createCatalogGuardBridge, type GuardMode } from '../policies/catalogGuardProxy';

async function main(): Promise<void> {
  const command = process.env.RELIABILITY_BENCH_UPSTREAM_CMD;
  if (!command) {
    console.error('RELIABILITY_BENCH_UPSTREAM_CMD is required');
    process.exit(2);
  }
  const argsJson = process.env.RELIABILITY_BENCH_UPSTREAM_ARGS_JSON ?? '[]';
  const envJson = process.env.RELIABILITY_BENCH_UPSTREAM_ENV_JSON ?? '{}';
  const cwd = process.env.RELIABILITY_BENCH_UPSTREAM_CWD || process.cwd();
  const mode: GuardMode = process.env.RELIABILITY_BENCH_GUARD_MODE === 'off' ? 'off' : 'on';
  const logFile = process.env.RELIABILITY_BENCH_GUARD_LOG;

  const args = JSON.parse(argsJson) as string[];
  const extraEnv = JSON.parse(envJson) as Record<string, string>;
  const mergedEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') mergedEnv[k] = v;
  }
  for (const [k, v] of Object.entries(extraEnv)) {
    mergedEnv[k] = v;
  }

  const onLog = (msg: string): void => {
    if (!logFile) return;
    try {
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`, 'utf8');
    } catch {
      /* ignore */
    }
  };

  onLog(`proxy start mode=${mode} cmd=${command}`);

  const upstreamTransport = new StdioClientTransport({
    command,
    args,
    cwd,
    env: mergedEnv,
  });
  const downstreamTransport = new StdioServerTransport();

  const handle = await createCatalogGuardBridge({
    upstreamTransport,
    downstreamTransport,
    mode,
    onLog,
  });

  const shutdown = async (): Promise<void> => {
    await handle.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
