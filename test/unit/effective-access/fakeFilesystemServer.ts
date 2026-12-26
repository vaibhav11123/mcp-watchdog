/**
 * In-memory stand-in for the pinned filesystem server, for driver tests only.
 * It speaks raw JSON-RPC over the SDK's InMemoryTransport, writes the same
 * stderr lines as the real server, and follows the documented roots contract
 * unless a fault knob says otherwise. No process, no filesystem, no network.
 */

import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  DIR_LABELS,
  PROBE_FILES,
  labelWithin,
  probeFileContent,
  type DirLabel,
} from '../../../packages/reliability-bench/src/effectiveAccess/protocolReference/contract';
import type {
  LaunchServer,
  ServerEndpoint,
  WorkTree,
} from '../../../packages/reliability-bench/src/effectiveAccess/protocolReference/driver';

export interface FakeFaults {
  /** Apply a stale roots/list answer instead of discarding it. */
  applyStaleAnswer?: boolean;
  /** Never answer initialize or server/discover. */
  silentOnConnect?: boolean;
  /** Answer list_allowed_directories with text the harness cannot parse. */
  garbleAllowedList?: boolean;
  /** Ignore --confine-roots. */
  ignoreConfine?: boolean;
  /** serverInfo.version to report. */
  reportVersion?: string;
}

const ROOT = '/virtual/work';

export function virtualTree(): WorkTree {
  const dirs = {} as Record<DirLabel, string>;
  const aliases = new Map<string, DirLabel>();
  for (const label of DIR_LABELS) {
    dirs[label] = `${ROOT}/${label}`;
    aliases.set(dirs[label], label);
  }
  const files: Record<string, string> = {};
  for (const fileLabel of Object.keys(PROBE_FILES)) files[fileLabel] = `${ROOT}/${fileLabel}`;
  return { dirs, files, aliases, rootUri: (label) => `file://${dirs[label]}` };
}

function labelOfPath(p: string): string | null {
  return p.startsWith(`${ROOT}/`) ? p.slice(ROOT.length + 1) : null;
}

export function fakeLauncher(faults: FakeFaults = {}): LaunchServer {
  return async ({ confineRoots, commandLineDirs }): Promise<ServerEndpoint> => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const listeners: Array<(chunk: string) => void> = [];
    const early: string[] = [];
    const log = (line: string) => {
      if (listeners.length === 0) early.push(`${line}\n`);
      for (const l of listeners) l(`${line}\n`);
    };
    const commandLine = commandLineDirs.map((d) => labelOfPath(d) as string);
    let allowed = [...commandLine];
    let rootsInForce = false;
    let generation = 0;
    let era: 'legacy' | 'modern' | null = null;
    let clientRoots = false;
    let barrier: Promise<void> = Promise.resolve();
    let nextServerId = 1;
    const pending = new Map<string, (roots: string[] | null) => void>();
    const confining = confineRoots && !faults.ignoreConfine && commandLine.length > 0;

    const send = (m: unknown) => serverSide.send(m as JSONRPCMessage);
    const describe = () => {
      if (rootsInForce && allowed.length === 0) {
        log(
          "Effective allowed directories: none. The client's Roots name no valid directory, so every path is refused until it exposes one again",
        );
        return;
      }
      const origin = !rootsInForce
        ? 'from the command line'
        : confining
          ? "from the client's Roots, confined to the command-line directories"
          : "from the client's Roots, which replaced the command-line directories";
      log(
        [
          `Effective allowed directories (${origin}):`,
          ...allowed.map((l) => `  ${ROOT}/${l}`),
        ].join('\n'),
      );
    };
    const requestRoots = (): Promise<string[] | null> => {
      const id = `s${nextServerId++}`;
      const p = new Promise<string[] | null>((resolve) => pending.set(id, resolve));
      void send({ jsonrpc: '2.0', id, method: 'roots/list' });
      return p;
    };
    const apply = (roots: string[]) => {
      let valid = roots;
      if (confining) {
        const kept = new Set<string>();
        const ignored: string[] = [];
        for (const r of roots) {
          const inside = commandLine.some((c) => labelWithin(r, c));
          const contained = commandLine.filter((c) => labelWithin(c, r));
          if (inside) kept.add(r);
          for (const c of contained) kept.add(c);
          if (!inside && contained.length === 0) ignored.push(r);
        }
        if (ignored.length > 0) {
          log(
            `Ignored client roots outside the command-line directories (--confine-roots): ${ignored.map((l) => `${ROOT}/${l}`).join(', ')}`,
          );
        }
        valid = [...kept];
      }
      if (valid.length > 0) {
        allowed = [...valid];
        rootsInForce = true;
        log(`Updated allowed directories from MCP roots: ${valid.length} valid directories`);
      } else if (rootsInForce) {
        allowed = [];
        log(
          'No valid root directories provided by client; access revoked until it exposes a root again',
        );
      } else {
        log('No valid root directories provided by client');
      }
      describe();
    };
    const refresh = (gen: number, failText: string) => {
      barrier = requestRoots().then((roots) => {
        if (roots === null) {
          log(failText);
          return;
        }
        if (gen !== generation && !faults.applyStaleAnswer) {
          log('Discarded a stale roots/list answer: a newer roots update has started');
          return;
        }
        apply(roots);
      });
    };

    const handleToolCall = async (id: unknown, params: Record<string, unknown>) => {
      await barrier;
      const name = params.name as string;
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      let result: Record<string, unknown>;
      if (name === 'list_allowed_directories') {
        const text = faults.garbleAllowedList
          ? 'directories unavailable'
          : `Allowed directories:\n${allowed.map((l) => `${ROOT}/${l}`).join('\n')}`;
        result = { content: [{ type: 'text', text }] };
      } else if (name === 'read_text_file') {
        const fileLabel = labelOfPath(String(args.path)) ?? '';
        const ok = allowed.some((l) => labelWithin(fileLabel, l));
        result = ok
          ? { content: [{ type: 'text', text: probeFileContent(fileLabel) }] }
          : {
              content: [
                {
                  type: 'text',
                  text: `Access denied - path outside allowed directories: ${String(args.path)}`,
                },
              ],
              isError: true,
            };
      } else {
        result = { content: [{ type: 'text', text: `unknown tool ${name}` }], isError: true };
      }
      await send({ jsonrpc: '2.0', id, result });
    };

    serverSide.onmessage = (message) => {
      const m = message as {
        id?: string | number;
        method?: string;
        params?: Record<string, unknown>;
        result?: { roots?: Array<{ uri: string }> };
        error?: unknown;
      };
      if (m.method === undefined && m.id !== undefined) {
        const resolve = pending.get(String(m.id));
        if (!resolve) return;
        pending.delete(String(m.id));
        resolve(
          m.error ? null : (m.result?.roots ?? []).map((r) => r.uri.replace(`file://${ROOT}/`, '')),
        );
        return;
      }
      const meta = (m.params?._meta ?? {}) as Record<string, unknown>;
      if (m.method === 'initialize') {
        if (faults.silentOnConnect) return;
        era = 'legacy';
        clientRoots = Boolean((m.params?.capabilities as { roots?: unknown } | undefined)?.roots);
        void send({
          jsonrpc: '2.0',
          id: m.id,
          result: {
            protocolVersion: m.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'fake-filesystem', version: faults.reportVersion ?? '0.0.0' },
          },
        });
        return;
      }
      if (m.method === 'server/discover') {
        if (faults.silentOnConnect) return;
        era = 'modern';
        void send({
          jsonrpc: '2.0',
          id: m.id,
          result: {
            supportedVersions: ['2026-07-28'],
            capabilities: { tools: {} },
            _meta: {
              'io.modelcontextprotocol/serverInfo': {
                name: 'fake-filesystem',
                version: faults.reportVersion ?? '0.0.0',
              },
            },
          },
        });
        return;
      }
      if (m.method === 'notifications/initialized') {
        const gen = ++generation;
        if (clientRoots) refresh(gen, 'Failed to request initial roots from client');
        else {
          log('Client does not support MCP Roots, using allowed directories set from server args');
          describe();
        }
        return;
      }
      if (m.method === 'notifications/roots/list_changed') {
        if (era !== 'legacy') return;
        const gen = ++generation;
        refresh(gen, 'Failed to request roots from client: Method not found');
        return;
      }
      if (m.method === 'tools/call' && m.params) {
        if (era === 'modern' && !meta['io.modelcontextprotocol/protocolVersion']) return;
        void handleToolCall(m.id, m.params);
      }
    };
    await serverSide.start();
    log('Secure MCP Filesystem Server running on stdio');
    describe();
    return {
      transport: clientSide,
      onStderr: (l) => {
        listeners.push(l);
        for (const chunk of early.splice(0)) l(chunk);
      },
    };
  };
}
