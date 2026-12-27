/**
 * The arm's way to the diagnostic tools: the same stdio server
 * (`diagnosticTools/serverMain.ts`) a host CLI launches, forwarding to the
 * episode's engine. D0 and harness agent loops use it as MCP clients, so every
 * arm calls the same primitives through the same server.
 *
 * Importable without the vscode module.
 */

import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  DIAGNOSTIC_CONFIG_ENV,
  DIAGNOSTIC_TOOLS,
  startDiagnosticService,
  type DiagnosticEngine,
} from '../diagnosticTools';
import { childEnv } from '../../hygiene/childEnv';
import type { ArmToolHost, ArmToolSession, StdioServerLaunch, ToolCallOutput } from './types';

const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export interface ToolHostOptions {
  readonly engine: DiagnosticEngine;
  readonly repoRoot: string;
  /** Holds per-agent server configs and token files; never inside the scored run directory. */
  readonly configDir: string;
  /** Per-call timeout for harness MCP sessions (default 120 s). */
  readonly callTimeoutMs?: number;
}

export interface ToolHostHandle extends ArmToolHost {
  /** Close every open session and the service. */
  close(): Promise<void>;
}

export async function startToolHost(opts: ToolHostOptions): Promise<ToolHostHandle> {
  const service = await startDiagnosticService(opts.engine);
  const sessions = new Set<ArmToolSession>();
  const configs = new Map<string, string>();
  const callTimeoutMs = opts.callTimeoutMs ?? 120_000;

  const serverLaunch = (agentId: string): StdioServerLaunch => {
    if (!AGENT_ID.test(agentId)) throw new Error(`invalid agent id ${JSON.stringify(agentId)}`);
    let configPath = configs.get(agentId);
    if (!configPath) {
      configPath = service.serverConfig(opts.configDir, agentId).configPath;
      configs.set(agentId, configPath);
    }
    return {
      command: process.execPath,
      args: [
        path.join(opts.repoRoot, 'node_modules/tsx/dist/cli.mjs'),
        path.join(
          opts.repoRoot,
          'packages/reliability-bench/src/fleetDoctor/diagnosticTools/serverMain.ts',
        ),
      ],
      env: { [DIAGNOSTIC_CONFIG_ENV]: configPath },
      cwd: opts.repoRoot,
    };
  };

  return {
    definitions: DIAGNOSTIC_TOOLS,
    serverLaunch,

    async connect(agentId) {
      const launch = serverLaunch(agentId);
      const transport = new StdioClientTransport({
        command: launch.command,
        args: [...launch.args],
        cwd: launch.cwd,
        env: childEnv({ extra: launch.env }),
        stderr: 'ignore',
      });
      const client = new Client({ name: `fleet-arm-${agentId}`, version: '1.0.0' });
      await client.connect(transport);
      let closed = false;
      const session: ArmToolSession = {
        agent_id: agentId,
        async call(name, args): Promise<ToolCallOutput> {
          const out = await client.callTool({ name, arguments: args }, undefined, {
            timeout: callTimeoutMs,
          });
          const content = Array.isArray(out.content) ? out.content : [];
          const text = content
            .map((c: { type?: string; text?: string }) => (c.type === 'text' ? c.text : ''))
            .join('');
          return { text, is_error: out.isError === true };
        },
        async close() {
          if (closed) return;
          closed = true;
          sessions.delete(session);
          await client.close().catch(() => undefined);
        },
      };
      sessions.add(session);
      return session;
    },

    async close() {
      await Promise.all([...sessions].map((s) => s.close()));
      await service.close();
    },
  };
}
