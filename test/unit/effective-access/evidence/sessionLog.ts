/**
 * Builds wire-tap logs through the real recorder, with the stderr lines
 * @modelcontextprotocol/server-filesystem 2.5.0 / 2.6.0 prints for its
 * allow-list and roots refreshes.
 */

import type { WireTapRecord } from '../../../../packages/reliability-bench/src/wiretap/format';
import {
  WireTapRecorder,
  type WireTapSink,
} from '../../../../packages/reliability-bench/src/wiretap/recorder';

export type RootsOutcome = 'updated' | 'revoked' | 'no_valid' | 'stale' | 'failed';

export class SessionLog {
  private readonly lines: string[] = [];
  private readonly recorder: WireTapRecorder;
  private nextServerId = 1;

  constructor(opts: { session?: string | null; args?: string[]; envNames?: string[] } = {}) {
    const sink: WireTapSink = { write: (line) => void this.lines.push(line) };
    let t = 0n;
    this.recorder = new WireTapRecorder({ sink, clock: () => (t += 1_000_000n) });
    this.recorder.record({
      kind: 'session_start',
      session: opts.session === undefined ? 'cell-1' : opts.session,
      wall_clock: '2026-12-26T14:00:00.000Z',
      proxy_pid: 4100,
      upstream: {
        command: 'node',
        args: opts.args ?? ['server-filesystem', '/w/b', '/w/shared'],
        cwd: '/w',
        env_names: opts.envNames ?? [],
      },
    });
    this.recorder.record({ kind: 'spawn', pid: 4101 });
  }

  c2s(msg: unknown): this {
    this.recorder.observe('c2s', Buffer.from(`${JSON.stringify(msg)}\n`, 'utf8'));
    return this;
  }

  s2c(msg: unknown): this {
    this.recorder.observe('s2c', Buffer.from(`${JSON.stringify(msg)}\n`, 'utf8'));
    return this;
  }

  stderr(text: string): this {
    this.recorder.observeStderr(Buffer.from(text.endsWith('\n') ? text : `${text}\n`, 'utf8'));
    return this;
  }

  listing(origin: string, dirs: readonly string[]): this {
    if (dirs.length === 0) {
      return this.stderr(
        origin === 'roots'
          ? "Effective allowed directories: none. The client's Roots name no valid directory, so every path is refused until it exposes one again"
          : 'Effective allowed directories: none. No command-line directories and no valid client Roots, so every path is refused',
      );
    }
    return this.stderr(
      [`Effective allowed directories (${origin}):`, ...dirs.map((d) => `  ${d}`)].join('\n'),
    );
  }

  startup(dirs: readonly string[]): this {
    this.stderr('Secure MCP Filesystem Server running on stdio');
    return this.listing('from the command line', dirs);
  }

  initialize(opts: { roots: boolean; commandLine?: readonly string[] }): this {
    this.c2s({
      jsonrpc: '2.0',
      id: 0,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        clientInfo: { name: 'scripted-host', version: '1.0.0' },
        capabilities: opts.roots ? { roots: { listChanged: true } } : {},
      },
    });
    this.s2c({
      jsonrpc: '2.0',
      id: 0,
      result: {
        protocolVersion: '2025-06-18',
        serverInfo: { name: 'secure-filesystem-server', version: '2.5.0' },
        capabilities: { tools: {}, resources: {} },
      },
    });
    this.c2s({ jsonrpc: '2.0', method: 'notifications/initialized' });
    if (!opts.roots) {
      const dirs = opts.commandLine ?? ['/w/b', '/w/shared'];
      this.stderr(
        `Client does not support MCP Roots, using allowed directories set from server args: [ ${dirs.map((d) => `'${d}'`).join(', ')} ]`,
      );
      this.listing('from the command line', dirs);
    }
    return this;
  }

  rootsListChanged(): this {
    return this.c2s({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
  }

  /** Server asks for roots; returns the id it used. */
  rootsRequest(): number {
    const id = this.nextServerId++;
    this.s2c({ jsonrpc: '2.0', id, method: 'roots/list' });
    return id;
  }

  rootsAnswer(id: number, roots: readonly string[]): this {
    return this.c2s({
      jsonrpc: '2.0',
      id,
      result: { roots: roots.map((r) => ({ uri: `file://${r}` })) },
    });
  }

  rootsOutcome(outcome: RootsOutcome, dirs: readonly string[] = [], replaced = true): this {
    const origin = replaced
      ? "from the client's Roots, which replaced the command-line directories"
      : "from the client's Roots";
    switch (outcome) {
      case 'updated':
        this.stderr(`Updated allowed directories from MCP roots: ${dirs.length} valid directories`);
        return this.listing(origin, dirs);
      case 'revoked':
        this.stderr(
          'No valid root directories provided by client; access revoked until it exposes a root again',
        );
        return this.listing('roots', []);
      case 'no_valid':
        this.stderr('No valid root directories provided by client');
        return this.listing('from the command line', dirs);
      case 'stale':
        return this.stderr('Discarded a stale roots/list answer: a newer roots update has started');
      case 'failed':
        return this.stderr('Failed to request roots from client: timed out');
    }
  }

  /** A full roots refresh: request, answer, outcome. */
  rootsRefresh(roots: readonly string[], outcome: RootsOutcome = 'updated'): this {
    const id = this.rootsRequest();
    this.rootsAnswer(id, roots);
    return this.rootsOutcome(outcome, roots);
  }

  callRequest(
    id: string | number,
    name: string,
    args: Record<string, unknown> = {},
    meta?: unknown,
  ) {
    return this.c2s({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
    });
  }

  callResult(id: string | number, text: string, isError = false): this {
    return this.s2c({
      jsonrpc: '2.0',
      id,
      result: { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) },
    });
  }

  call(
    id: string | number,
    name: string,
    args: Record<string, unknown>,
    text: string,
    isError = false,
  ) {
    return this.callRequest(id, name, args).callResult(id, text, isError);
  }

  end(): this {
    this.recorder.record({ kind: 'exit', code: 0, signal: null });
    this.recorder.close();
    return this;
  }

  records(): WireTapRecord[] {
    return this.lines.map((l) => JSON.parse(l) as WireTapRecord);
  }
}
