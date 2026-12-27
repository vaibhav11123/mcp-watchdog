import * as path from 'path';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  createCatalogGuardBridge,
  type GuardCapabilityPolicy,
  type GuardMode,
  UnsupportedUpstreamCapabilitiesError,
} from '../../packages/probe-core/src/guard/catalogGuard';
import { redactSecrets } from '../secretRedact';

export interface ParsedGuardArgs {
  ok: boolean;
  help?: boolean;
  mode: GuardMode;
  capabilityPolicy: GuardCapabilityPolicy;
  cwd?: string;
  upstreamCommand: string;
  upstreamArgs: string[];
  error?: string;
}

export function parseGuardArgs(argv: readonly string[]): ParsedGuardArgs {
  let mode: GuardMode = 'on';
  let capabilityPolicy: GuardCapabilityPolicy = 'transparent';
  let cwd: string | undefined;
  let help = false;

  const sepIdx = argv.indexOf('--');
  const ownFlags = sepIdx >= 0 ? argv.slice(0, sepIdx) : argv.slice(0);
  const rest = sepIdx >= 0 ? argv.slice(sepIdx + 1) : [];

  for (let i = 0; i < ownFlags.length; i += 1) {
    const tok = ownFlags[i]!;
    if (tok === 'guard') continue;
    if (tok === '-h' || tok === '--help') {
      help = true;
    } else if (tok === '--off') {
      mode = 'off';
    } else if (tok === '--on') {
      mode = 'on';
    } else if (tok === '--strict-tools-only') {
      capabilityPolicy = 'strict_tools_only';
    } else if (tok === '--transparent') {
      capabilityPolicy = 'transparent';
    } else if (tok === '--cwd' && ownFlags[i + 1]) {
      cwd = path.resolve(ownFlags[++i]!);
    }
  }

  if (help) {
    return {
      ok: true,
      help: true,
      mode,
      capabilityPolicy,
      cwd,
      upstreamCommand: '',
      upstreamArgs: [],
    };
  }

  const upstreamCommand = rest[0] ?? '';
  const upstreamArgs = rest.slice(1);
  if (!upstreamCommand) {
    return {
      ok: false,
      mode,
      capabilityPolicy,
      cwd,
      upstreamCommand: '',
      upstreamArgs: [],
      error: 'guard requires `-- <upstream-command> [upstream-args...]`',
    };
  }

  return {
    ok: true,
    mode,
    capabilityPolicy,
    cwd,
    upstreamCommand,
    upstreamArgs,
  };
}

/** `prog` is how the user runs Watchdog; the command registry passes `$0`. */
export function guardUsage(prog = 'mcp-watchdog'): string {
  return `Usage: ${prog} guard [--off] [--strict-tools-only] [--cwd <dir>] -- <command> [args...]

Catalog Guard stdio MCP proxy. Configure this as the MCP server in your host, in front of
the real server.

Exit codes: 0 the session ended, 1 the server failed to start, 2 usage error,
3 --strict-tools-only refused a server that offers more than tools.

Notes:
  - Prevents in-flight generation-stale tools/list responses from overwriting newer catalogs.
  - Transparently forwards tools, prompts, resources, logging, completions, notifications,
    and request cancellation (or pass --strict-tools-only to reject non-tool capabilities).
  - Never prints secret env or header values; upstream inherits process env without CLI arg leakage.
`;
}

/**
 * Run the Watchdog Catalog Guard stdio proxy bridging stdin/stdout to a spawned upstream
 * stdio MCP server until stdin closes, upstream exits, or SIGINT/SIGTERM arrives.
 */
export async function runGuardCli(argv: readonly string[]): Promise<number> {
  const parsed = parseGuardArgs(argv);
  if (parsed.help) {
    process.stdout.write(guardUsage());
    return 0;
  }
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n${guardUsage()}`);
    return 2;
  }

  const safeEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') safeEnv[k] = v;
  }

  const upstreamTransport = new StdioClientTransport({
    command: parsed.upstreamCommand,
    args: parsed.upstreamArgs,
    ...(parsed.cwd ? { cwd: parsed.cwd } : {}),
    env: safeEnv,
    stderr: 'pipe',
  });

  if (upstreamTransport.stderr) {
    upstreamTransport.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      for (const line of text.split('\n')) {
        if (line.trim()) {
          process.stderr.write(`${redactSecrets(line)}\n`);
        }
      }
    });
  }

  const downstreamTransport = new StdioServerTransport();

  let bridge;
  try {
    bridge = await createCatalogGuardBridge({
      upstreamTransport,
      downstreamTransport,
      mode: parsed.mode,
      capabilityPolicy: parsed.capabilityPolicy,
      onLog: (msg) => {
        if (process.env.MCP_WATCHDOG_GUARD_DEBUG === '1') {
          process.stderr.write(`[mcp-watchdog-guard] ${redactSecrets(msg)}\n`);
        }
      },
    });
  } catch (err) {
    const code = err instanceof UnsupportedUpstreamCapabilitiesError ? 3 : 1;
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[mcp-watchdog-guard] startup failed: ${redactSecrets(msg)}\n`);
    await upstreamTransport.close().catch(() => {});
    return code;
  }

  return await new Promise<number>((resolve) => {
    let settled = false;
    const shutdown = async (exitCode: number) => {
      if (settled) return;
      settled = true;
      process.off('SIGINT', onSig);
      process.off('SIGTERM', onSig);
      process.stdin.off('end', onStdinEnd);
      process.stdin.off('close', onStdinEnd);
      await bridge.close().catch(() => {});
      await upstreamTransport.close().catch(() => {});
      resolve(exitCode);
    };

    const onSig = () => {
      void shutdown(0);
    };
    const onStdinEnd = () => {
      void shutdown(0);
    };

    process.on('SIGINT', onSig);
    process.on('SIGTERM', onSig);
    process.stdin.on('end', onStdinEnd);
    process.stdin.on('close', onStdinEnd);

    const prevUpstreamClose = upstreamTransport.onclose;
    upstreamTransport.onclose = () => {
      prevUpstreamClose?.();
      void shutdown(0);
    };
    const prevDownstreamClose = downstreamTransport.onclose;
    downstreamTransport.onclose = () => {
      prevDownstreamClose?.();
      void shutdown(0);
    };
  });
}
