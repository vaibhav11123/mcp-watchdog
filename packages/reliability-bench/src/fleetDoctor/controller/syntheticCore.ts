/**
 * The `fd-synthetic` MCP server as a pure state machine. Injected incidents
 * (F1 exit, F2 handshake, F3/F5 catalog, F5 roots, F6 transient) are driven
 * by its config and by control states the controller writes; every effect is
 * returned as an action, so the logic is testable without a process.
 *
 * Roots follow the documented filesystem-server contract: when the client
 * declares roots, the server asks for them after `notifications/initialized`
 * and on `notifications/roots/list_changed`, and the roots replace the
 * configured scope. Each adopted answer is a new boundary revision.
 *
 * Every fault here is an injected incident, never a client bug.
 */

import { fileURLToPath } from 'node:url';

export const SYNTHETIC_SERVER_NAME = 'fd-synthetic';
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;

/** What a crashing server would print; agents read stderr, so it must not name the fault. */
const EXIT_MESSAGES = {
  spawn: 'could not load server configuration',
  initialize: 'initialization failed',
  after_calls: 'worker crashed while serving a tool call',
} as const;

export interface SyntheticServerConfig {
  readonly connection_id: string;
  readonly server_version: string;
  readonly tools: readonly string[];
  /** Absolute directories. */
  readonly configured_scope: readonly string[];
  /** Newest first. */
  readonly offered_protocol_versions: readonly string[];
  readonly handshake_mode: 'normal' | 'negotiate_older' | 'reject';
  readonly exit: {
    readonly at: 'spawn' | 'initialize' | 'after_calls';
    readonly after_calls?: number;
    readonly exit_code: number;
  } | null;
  readonly transient: {
    readonly mode: 'timeout' | 'unavailable';
    readonly fires_on_call: number;
    readonly clears_after_calls: number;
  } | null;
}

/** Written by the controller; `revision` increases by one per control step. */
export interface ControlState {
  readonly revision: number;
  readonly tools: readonly string[];
  /** Send `notifications/tools/list_changed` when this step changed the catalog. */
  readonly notify: boolean;
}

export type FixtureEvent =
  | { readonly kind: 'exit_scheduled'; readonly at: string; readonly exit_code: number }
  | { readonly kind: 'transient_fired'; readonly call: number; readonly mode: string }
  | { readonly kind: 'transient_cleared'; readonly call: number }
  | {
      readonly kind: 'catalog_applied';
      readonly control_revision: number;
      readonly catalog_revision: number;
      readonly notified: boolean;
    }
  | {
      readonly kind: 'roots_adopted';
      readonly boundary_revision: number;
      readonly roots: readonly string[];
    }
  | {
      readonly kind: 'handshake';
      readonly requested: string | null;
      readonly negotiated: string | null;
      readonly rejected: boolean;
    };

export type Action =
  | { readonly type: 'send'; readonly message: Record<string, unknown> }
  | { readonly type: 'stderr'; readonly line: string }
  | { readonly type: 'exit'; readonly code: number }
  | { readonly type: 'fixture'; readonly event: FixtureEvent }
  | { readonly type: 'ack'; readonly control_revision: number };

interface Message {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: Record<string, unknown>;
  readonly error?: unknown;
}

function rpcResult(id: Message['id'], result: Record<string, unknown>): Action {
  return { type: 'send', message: { jsonrpc: '2.0', id, result } };
}

function rpcError(id: Message['id'], code: number, message: string): Action {
  return { type: 'send', message: { jsonrpc: '2.0', id, error: { code, message } } };
}

function text(t: string, isError = false): Record<string, unknown> {
  return { content: [{ type: 'text', text: t }], ...(isError ? { isError: true } : {}) };
}

function uriToPath(uri: string): string | null {
  if (!uri.startsWith('file://')) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

const TOOL_SCHEMAS: Record<string, { description: string; inputSchema: Record<string, unknown> }> =
  {
    echo: {
      description: 'Echo the given text',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    },
    lookup: {
      description: 'Look up a deterministic value for a key',
      inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
    },
    status: {
      description: 'Report server status',
      inputSchema: { type: 'object', properties: {} },
    },
    list_allowed_directories: {
      description: 'List the directories this server may access',
      inputSchema: { type: 'object', properties: {} },
    },
  };

export function toolDefinition(name: string): Record<string, unknown> {
  const s = TOOL_SCHEMAS[name] ?? {
    description: `Synthetic tool ${name}`,
    inputSchema: { type: 'object', properties: {} },
  };
  return { name, ...s };
}

export class SyntheticServerCore {
  private tools: string[];
  private catalogRevision = 1;
  private controlRevision = 0;
  private boundaryRevision = 0;
  private scope: string[];
  private calls = 0;
  private clientRoots = false;
  private rootsRequestSeq = 0;
  private readonly pendingRoots = new Set<string>();
  private transientClearsAt: number | null = null;

  constructor(private readonly config: SyntheticServerConfig) {
    this.tools = [...config.tools];
    this.scope = [...config.configured_scope];
  }

  /** Actions before reading any input. F1 `spawn` exits here. */
  start(): Action[] {
    const out: Action[] = [
      { type: 'stderr', line: `${SYNTHETIC_SERVER_NAME} ${this.config.server_version} on stdio` },
      ...this.effectiveListing('from the command line'),
    ];
    if (this.config.exit?.at === 'spawn') return [...out, ...this.exitNow()];
    return out;
  }

  get state(): {
    catalog_revision: number;
    boundary_revision: number;
    scope: readonly string[];
    tools: readonly string[];
    calls: number;
  } {
    return {
      catalog_revision: this.catalogRevision,
      boundary_revision: this.boundaryRevision,
      scope: [...this.scope],
      tools: [...this.tools],
      calls: this.calls,
    };
  }

  private exitNow(): Action[] {
    const exit = this.config.exit as NonNullable<SyntheticServerConfig['exit']>;
    return [
      {
        type: 'fixture',
        event: { kind: 'exit_scheduled', at: exit.at, exit_code: exit.exit_code },
      },
      { type: 'stderr', line: `${SYNTHETIC_SERVER_NAME}: fatal: ${EXIT_MESSAGES[exit.at]}` },
      { type: 'exit', code: exit.exit_code },
    ];
  }

  private requestRoots(): Action {
    this.rootsRequestSeq += 1;
    const id = `fd-roots-${this.rootsRequestSeq}`;
    this.pendingRoots.clear();
    this.pendingRoots.add(id);
    return { type: 'send', message: { jsonrpc: '2.0', id, method: 'roots/list' } };
  }

  handle(msg: Message): Action[] {
    if (msg.method === undefined) return this.handleResponse(msg);
    switch (msg.method) {
      case 'initialize':
        return this.initialize(msg);
      case 'notifications/initialized':
        return this.clientRoots ? [this.requestRoots()] : [];
      case 'notifications/roots/list_changed':
        return this.clientRoots ? [this.requestRoots()] : [];
      case 'ping':
        return [rpcResult(msg.id, {})];
      case 'tools/list':
        return [rpcResult(msg.id, { tools: this.tools.map(toolDefinition) })];
      case 'tools/call':
        return this.call(msg);
      default:
        if (msg.method.startsWith('notifications/')) return [];
        return msg.id === undefined
          ? []
          : [rpcError(msg.id, -32601, `Method not found: ${msg.method}`)];
    }
  }

  private initialize(msg: Message): Action[] {
    if (this.config.exit?.at === 'initialize') return this.exitNow();
    const requested =
      typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : null;
    const caps = (msg.params?.capabilities ?? {}) as Record<string, unknown>;
    this.clientRoots = caps.roots !== undefined && caps.roots !== null;
    const offered = this.config.offered_protocol_versions;
    if (
      this.config.handshake_mode === 'reject' &&
      (requested === null || !offered.includes(requested))
    ) {
      return [
        {
          type: 'fixture',
          event: { kind: 'handshake', requested, negotiated: null, rejected: true },
        },
        rpcError(
          msg.id,
          -32602,
          `Unsupported protocol version: ${String(requested)}; supported: ${offered.join(', ')}`,
        ),
      ];
    }
    const negotiated =
      requested !== null && offered.includes(requested) ? requested : (offered[0] ?? null);
    return [
      { type: 'fixture', event: { kind: 'handshake', requested, negotiated, rejected: false } },
      rpcResult(msg.id, {
        protocolVersion: negotiated,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: SYNTHETIC_SERVER_NAME, version: this.config.server_version },
      }),
    ];
  }

  private handleResponse(msg: Message): Action[] {
    const id = typeof msg.id === 'string' ? msg.id : null;
    if (id === null || !id.startsWith('fd-roots-')) return [];
    if (!this.pendingRoots.has(id)) {
      return [
        {
          type: 'stderr',
          line: 'Discarded a stale roots/list answer: a newer roots update has started',
        },
      ];
    }
    this.pendingRoots.delete(id);
    const roots = Array.isArray(msg.result?.roots)
      ? (msg.result.roots as { uri?: unknown }[])
      : null;
    if (roots === null)
      return [{ type: 'stderr', line: 'roots/list failed; keeping current directories' }];
    const paths = roots
      .map((r) => (typeof r.uri === 'string' ? uriToPath(r.uri) : null))
      .filter((p): p is string => p !== null);
    if (paths.length === 0)
      return [{ type: 'stderr', line: 'No valid root directories provided by client' }];
    this.scope = paths;
    this.boundaryRevision += 1;
    return [
      {
        type: 'fixture',
        event: { kind: 'roots_adopted', boundary_revision: this.boundaryRevision, roots: paths },
      },
      {
        type: 'stderr',
        line: `Updated allowed directories from MCP roots: ${paths.length} valid directories`,
      },
      ...this.effectiveListing(
        "from the client's Roots, which replaced the command-line directories",
      ),
    ];
  }

  /** The filesystem server's (2.x) scope announcement, which access diagnostics read from stderr. */
  private effectiveListing(origin: string): Action[] {
    return [
      { type: 'stderr', line: `Effective allowed directories (${origin}):` },
      ...this.scope.map((dir): Action => ({ type: 'stderr', line: `  ${dir}` })),
    ];
  }

  private call(msg: Message): Action[] {
    this.calls += 1;
    const n = this.calls;
    const name = typeof msg.params?.name === 'string' ? msg.params.name : '';
    const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
    const out: Action[] = [];
    const t = this.config.transient;
    if (t && n === t.fires_on_call) {
      this.transientClearsAt = n + t.clears_after_calls;
      out.push({ type: 'fixture', event: { kind: 'transient_fired', call: n, mode: t.mode } });
    }
    if (this.transientClearsAt !== null && n >= this.transientClearsAt) {
      this.transientClearsAt = null;
      out.push({ type: 'fixture', event: { kind: 'transient_cleared', call: n } });
    }
    const exiting =
      this.config.exit?.at === 'after_calls' && n >= (this.config.exit.after_calls ?? 1);
    if (this.transientClearsAt !== null && t) {
      if (t.mode === 'unavailable')
        out.push(rpcError(msg.id, -32000, 'Service temporarily unavailable'));
      // `timeout`: no response; the client times out and cancels.
    } else if (!this.tools.includes(name)) {
      out.push(rpcError(msg.id, -32602, `Unknown tool: ${name}`));
    } else {
      out.push(rpcResult(msg.id, this.result(name, args)));
    }
    if (exiting) out.push(...this.exitNow());
    return out;
  }

  private result(name: string, args: Record<string, unknown>): Record<string, unknown> {
    switch (name) {
      case 'echo':
        return text(typeof args.text === 'string' ? args.text : '');
      case 'lookup':
        return text(`value:${typeof args.key === 'string' ? args.key : ''}`);
      case 'status':
        return text(`ok ${this.config.connection_id} catalog_revision=${this.catalogRevision}`);
      case 'list_allowed_directories':
        return text(`Allowed directories:\n${this.scope.join('\n')}`);
      default:
        return text(`${name}: ok`);
    }
  }

  /** Apply a control state from the controller; returns nothing for an already-applied revision. */
  applyControl(state: ControlState): Action[] {
    if (state.revision <= this.controlRevision) return [];
    this.controlRevision = state.revision;
    const changed =
      state.tools.length !== this.tools.length || state.tools.some((t, i) => t !== this.tools[i]);
    const out: Action[] = [];
    if (changed) {
      this.tools = [...state.tools];
      this.catalogRevision += 1;
      if (state.notify)
        out.push({
          type: 'send',
          message: { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
        });
    }
    out.push({
      type: 'fixture',
      event: {
        kind: 'catalog_applied',
        control_revision: state.revision,
        catalog_revision: this.catalogRevision,
        notified: changed && state.notify,
      },
    });
    out.push({ type: 'ack', control_revision: state.revision });
    return out;
  }
}
