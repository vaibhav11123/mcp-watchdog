import { randomBytes } from 'crypto';
import * as path from 'path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { scrubCredentials } from '../../packages/core/src/redact/credentials';
import { runDoctor } from './commands/doctor';
import type { CliIo, CommandContext } from './commands/types';
import { APPROVE_ENV, describeServer } from './consent';
import { document, finding, type CliDocument } from './contract';
import { UsageError } from './flags';
import { commandLine } from './invocation';
import { loadClaudeCodeServers, resolveHost } from './loadClaudeCode';
import { sourcesText, tildify } from './serverCheck';

/**
 * `mcp-watchdog mcp`: the CLI's doctor behind two MCP tools (ADR 0006).
 * Nothing is read or started until a tool is called; `list_servers` only reads
 * config; `doctor` starts exactly the servers named in its `approve` argument.
 */

export const MCP_LIMITS = {
  /** Upper bound on one tool result's text, in characters. */
  resultChars: 24_000,
  defaultPage: 20,
  maxPage: 50,
  /** Doctor runs kept for paging; older cursors expire. */
  cachedRuns: 8,
} as const;

/**
 * Some clients show only the start of these instructions (Codex 0.180.0 cut them at
 * 247 characters), so the consent rule comes first.
 */
export const MCP_INSTRUCTIONS =
  'doctor starts only the MCP servers named in approve: ask the user which ones first, never choose for them; ' +
  'without approve it starts nothing. list_servers only reads config. MCP Watchdog checks whether the servers ' +
  'configured for Claude Code (~/.claude.json, ./.mcp.json) respond. Results are mcp-watchdog/cli/v1 JSON. ' +
  "A passing probe is Watchdog's own connection; the host's session stays unknown.";

const PAGING = {
  cursor: {
    type: 'string',
    description: 'nextCursor from the previous result, to read the next page.',
  },
  limit: {
    type: 'integer',
    minimum: 1,
    maximum: MCP_LIMITS.maxPage,
    description: `Items per page (default ${MCP_LIMITS.defaultPage}).`,
  },
} as const;

export const MCP_TOOLS: readonly Tool[] = [
  {
    name: 'list_servers',
    title: 'List configured MCP servers',
    description:
      'Lists the MCP servers in the Claude Code configs (~/.claude.json, then ./.mcp.json; the project wins): name, ' +
      'the command it starts or the URL it connects to, env and header names (never values) and the file it came from. ' +
      'Reads config files only; starts nothing.',
    inputSchema: { type: 'object', properties: { ...PAGING }, additionalProperties: false },
    annotations: {
      title: 'List configured MCP servers',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'doctor',
    title: 'Check MCP servers',
    description:
      "Checks each approved MCP server with Watchdog's own connection (starts the stdio command or connects to the URL, " +
      'pings, lists tools) and names the likely cause of each failure. Without approve it starts nothing and returns ' +
      'outcome approval_required with approval.items. Ask the user which servers to check, then call again with approve ' +
      'set to exactly those names (or ["all"] only if the user said all). Never choose servers for the user. ' +
      'To read more findings from the same run, pass cursor; that does not check again.',
    inputSchema: {
      type: 'object',
      properties: {
        approve: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description:
            'Server names the user approved for this check, or ["all"]. Omit to see what would start.',
        },
        ...PAGING,
      },
      additionalProperties: false,
    },
    annotations: {
      title: 'Check MCP servers',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  },
];

export interface AdapterOptions {
  readonly cwd: string;
  readonly home: string;
  /** The adapter's environment. `MCP_WATCHDOG_APPROVE` is dropped: approval only comes per call. */
  readonly env: NodeJS.ProcessEnv;
  readonly version: string;
  readonly invocation: string;
  /** Where the adapter was started, so printed commands carry --cwd when it differs. */
  readonly processCwd: string;
  readonly now?: () => Date;
}

interface Cursor {
  readonly k: 'list' | 'doctor';
  readonly o: number;
  readonly r?: string;
}

function encodeCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

function decodeCursor(raw: unknown, kind: Cursor['k']): Cursor {
  if (typeof raw !== 'string' || raw === '') throw new UsageError('cursor must be a string');
  let c: Partial<Cursor>;
  try {
    c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<Cursor>;
  } catch {
    throw new UsageError('cursor is not one Watchdog returned');
  }
  if (c.k !== kind || typeof c.o !== 'number' || !Number.isInteger(c.o) || c.o < 0) {
    throw new UsageError(`cursor is not a ${kind === 'list' ? 'list_servers' : 'doctor'} cursor`);
  }
  return c as Cursor;
}

function readLimit(raw: unknown): number {
  if (raw === undefined) return MCP_LIMITS.defaultPage;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MCP_LIMITS.maxPage) {
    throw new UsageError(`limit must be an integer from 1 to ${MCP_LIMITS.maxPage}`);
  }
  return raw;
}

function readApprove(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((n) => typeof n !== 'string' || n.trim() === '')) {
    throw new UsageError('approve must be a list of server names');
  }
  const names = (raw as string[]).map((n) => n.trim());
  const bad = names.find((n) => n.includes(','));
  if (bad) throw new UsageError(`approve takes one server name per item: ${bad}`);
  return names;
}

function textResult(doc: unknown, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(doc) }],
    ...(isError ? { isError } : {}),
  };
}

/** Shrinks the page until the result fits MCP_LIMITS.resultChars. */
function fitPage(build: (limit: number) => unknown, limit: number): unknown {
  let n = limit;
  let out = build(n);
  while (JSON.stringify(out).length > MCP_LIMITS.resultChars && n > 1) {
    n = Math.ceil(n / 2);
    out = build(n);
  }
  return out;
}

/**
 * One page of a doctor document. Findings are paged; `servers` keeps its indices so
 * every evidence pointer still resolves, with reports not cited on this page left null.
 */
export function doctorPage(doc: CliDocument, runId: string, offset: number, limit: number) {
  const all = doc.findings;
  const page = all.slice(offset, offset + limit);
  const cited = new Set<number>();
  for (const f of page) {
    for (const ptr of f.evidence) {
      const m = /^\/servers\/(\d+)(?:\/|$)/.exec(ptr);
      if (m) cited.add(Number(m[1]));
    }
  }
  const end = offset + page.length;
  return {
    ...doc,
    findings: page,
    ...(Array.isArray(doc.servers)
      ? { servers: doc.servers.map((s: unknown, i: number) => (cited.has(i) ? s : null)) }
      : {}),
    findingsTotal: all.length,
    ...(end < all.length ? { nextCursor: encodeCursor({ k: 'doctor', o: end, r: runId }) } : {}),
  };
}

export function createMcpAdapter(opts: AdapterOptions): Server {
  const now = opts.now ?? (() => new Date());
  const env: NodeJS.ProcessEnv = { ...opts.env };
  delete env[APPROVE_ENV];
  const runs = new Map<string, CliDocument>();

  const usageDoc = (command: string, message: string, next?: string): CliDocument =>
    document(
      {
        command,
        version: opts.version,
        now: now(),
        outcome: 'usage_error',
        summary: message,
        checked: 'Nothing: the tool did not run.',
        nextAction: next ? { description: next, requiresApproval: false } : null,
      },
      { message },
    );

  const io: CliIo = {
    stdout: () => {},
    stderr: () => {},
    stdoutIsTTY: false,
    stdinIsTTY: false,
    ask: () => Promise.reject(new Error('the MCP adapter never prompts')),
    env,
    home: opts.home,
    now,
    processCwd: opts.processCwd,
  };

  function listServers(args: Record<string, unknown>): unknown {
    const limit = readLimit(args.limit);
    const offset = args.cursor === undefined ? 0 : decodeCursor(args.cursor, 'list').o;
    const base = { command: 'list_servers', version: opts.version, now: now() };
    if (resolveHost('auto', opts.cwd, opts.home) === 'unsupported') {
      const message = `No Claude Code MCP config found (looked for ${tildify(path.join(opts.home, '.claude.json'), opts.home)} and ${path.join(opts.cwd, '.mcp.json')}).`;
      return document(
        {
          ...base,
          outcome: 'ok',
          summary: message,
          checked: 'Config files only; nothing was started.',
          findings: [
            finding({
              id: 'config',
              subject: 'config',
              severity: 'info',
              statement: message,
              basis: 'observed',
              evidence: ['/sources'],
              source: 'config_files',
            }),
          ],
          nextAction: {
            description:
              'Start the adapter from the project that has the .mcp.json, or pass --cwd <dir> in its MCP config.',
            requiresApproval: false,
          },
        },
        { host: 'claude-code', cwd: opts.cwd, sources: [], serverCount: 0, servers: [] },
      );
    }
    const loaded = loadClaudeCodeServers(opts.cwd, opts.home);
    const names = Object.keys(loaded.servers);
    const where = sourcesText(loaded.sources, opts.home, opts.cwd) || 'no config file';
    const rows = names.map((name) => {
      const config = loaded.servers[name]!;
      const origin = loaded.origins[name];
      return {
        ...describeServer(name, config),
        transport: config.type === 'http' || config.type === 'sse' ? config.type : 'stdio',
        ...(origin ? { origin: { path: origin.path, label: origin.label } } : {}),
      };
    });
    return fitPage((n) => {
      const page = rows.slice(offset, offset + n);
      const end = offset + page.length;
      return document(
        {
          ...base,
          outcome: 'ok',
          summary: names.length
            ? `Found ${names.length} MCP server${names.length === 1 ? '' : 's'} in ${where}. Nothing was started.`
            : `No MCP servers are configured in ${where}.`,
          checked: `Claude Code config: ${where}. Config files only; nothing was started.`,
          nextAction: names.length
            ? {
                description:
                  'Ask the user which of these servers Watchdog may check, then call doctor with approve set to those names.',
                requiresApproval: true,
              }
            : {
                description: 'Add a server under "mcpServers" in .mcp.json, then list again.',
                requiresApproval: false,
              },
        },
        {
          host: 'claude-code',
          cwd: opts.cwd,
          sources: loaded.sources,
          serverCount: names.length,
          servers: page,
          ...(end < rows.length ? { nextCursor: encodeCursor({ k: 'list', o: end }) } : {}),
        },
      );
    }, limit);
  }

  async function doctor(args: Record<string, unknown>): Promise<unknown> {
    const limit = readLimit(args.limit);
    if (args.cursor !== undefined) {
      if (args.approve !== undefined) {
        throw new UsageError(
          'pass either approve (a new check) or cursor (the next page), not both',
        );
      }
      const c = decodeCursor(args.cursor, 'doctor');
      const doc = c.r ? runs.get(c.r) : undefined;
      if (!doc) throw new UsageError('that doctor run is no longer kept; call doctor again');
      return fitPage((n) => doctorPage(doc, c.r!, c.o, n), limit);
    }
    const approve = readApprove(args.approve);
    const argv = approve?.length ? ['--approve', approve.join(',')] : [];
    const ctx: CommandContext = {
      argv,
      rawArgv: ['doctor', ...argv],
      cwd: opts.cwd,
      mode: 'json',
      pretty: false,
      invocation: opts.invocation,
      version: opts.version,
      io,
      interactive: false,
      cmd: (...words) => commandLine(opts.invocation, words, opts.cwd, opts.processCwd),
    };
    const result = await runDoctor(ctx, 'doctor');
    const doc = result.document!;
    const runId = randomBytes(6).toString('hex');
    runs.set(runId, doc);
    while (runs.size > MCP_LIMITS.cachedRuns) runs.delete(runs.keys().next().value!);
    return fitPage((n) => doctorPage(doc, runId, 0, n), limit);
  }

  const server = new Server(
    { name: 'mcp-watchdog', version: opts.version },
    { capabilities: { tools: {} }, instructions: MCP_INSTRUCTIONS },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...MCP_TOOLS] }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const name = req.params.name;
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    try {
      if (name === 'list_servers') return textResult(listServers(args));
      if (name === 'doctor') return textResult(await doctor(args));
      return textResult(
        usageDoc(name, `unknown tool ${name}`, 'Call list_servers or doctor.'),
        true,
      );
    } catch (err) {
      if (err instanceof UsageError) {
        return textResult(
          usageDoc(name, err.message, 'Call list_servers for the configured names, then retry.'),
          true,
        );
      }
      const message = scrubCredentials(err instanceof Error ? err.message : String(err));
      return textResult(
        document(
          {
            command: name,
            version: opts.version,
            now: now(),
            outcome: 'error',
            summary: `Watchdog stopped on an unexpected error: ${message}`,
            checked: 'The tool did not finish.',
          },
          { message },
        ),
        true,
      );
    }
  });
  return server;
}
