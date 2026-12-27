/**
 * Pure helpers for scripts/measure/runtime.ts: statistics, fleet configs, process-tree
 * parsing, strace network parsing and agent-context cost. No I/O here, so unit tests
 * run without network, processes or a VS Code host.
 */

export const RESULT_SCHEMA = 'mcp-watchdog/runtime-measure/v1';
export const TOKEN_METHOD = 'ceil(utf8Bytes / 4); an approximation, not a model tokenizer';

export interface Summary {
  n: number;
  median: number | null;
  min: number | null;
  max: number | null;
  p95: number | null;
  mean: number | null;
}

export function round(value: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const a = [...values].sort((x, y) => x - y);
  const mid = Math.floor(a.length / 2);
  return a.length % 2 === 0 ? (a[mid - 1]! + a[mid]!) / 2 : a[mid]!;
}

/** Nearest-rank percentile. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const a = [...values].sort((x, y) => x - y);
  const idx = Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1));
  return a[idx]!;
}

export function summarize(values: readonly number[]): Summary {
  if (values.length === 0) {
    return { n: 0, median: null, min: null, max: null, p95: null, mean: null };
  }
  const r = (v: number | null): number | null => (v === null ? null : round(v));
  return {
    n: values.length,
    median: r(median(values)),
    min: r(Math.min(...values)),
    max: r(Math.max(...values)),
    p95: r(percentile(values, 95)),
    mean: r(values.reduce((s, v) => s + v, 0) / values.length),
  };
}

export interface ContextCost {
  bytes: number;
  lines: number;
  approxTokens: number;
}

export function contextCost(text: string): ContextCost {
  const bytes = Buffer.byteLength(text, 'utf8');
  const lines = text.length === 0 ? 0 : text.split('\n').filter((l) => l.length > 0).length;
  return { bytes, lines, approxTokens: Math.ceil(bytes / 4) };
}

/**
 * The CLI spills compact output above its byte budget to a file and prints a pointer
 * (`{"spilled":true,"path":...}`). Returns the spill path when stdout is such a pointer.
 */
export function spillPath(stdout: string): string | null {
  try {
    const v = JSON.parse(stdout) as { spilled?: unknown; path?: unknown };
    return v && v.spilled === true && typeof v.path === 'string' ? v.path : null;
  } catch {
    return null;
  }
}

export interface FleetSpec {
  healthy: number;
  hang?: number;
  missingBinary?: number;
  refusedHttp?: number;
  http?: number;
}

export interface FleetPaths {
  nodePath: string;
  fixturePath: string;
  marker: string;
  /** Streamable HTTP fixture URL; required when spec.http > 0. */
  httpUrl?: string;
  /** A loopback URL with nothing listening; required when spec.refusedHttp > 0. */
  refusedUrl?: string;
  missingCommand?: string;
}

export type McpServerEntry = { command: string; args: string[] } | { type: 'http'; url: string };

export function fleetSize(spec: FleetSpec): number {
  return (
    spec.healthy +
    (spec.hang ?? 0) +
    (spec.missingBinary ?? 0) +
    (spec.refusedHttp ?? 0) +
    (spec.http ?? 0)
  );
}

/** Claude Code `.mcp.json` body for a synthetic fleet. Names are stable and ordinal. */
export function buildFleetConfig(
  spec: FleetSpec,
  paths: FleetPaths,
): { mcpServers: Record<string, McpServerEntry> } {
  const servers: Record<string, McpServerEntry> = {};
  const pad = (i: number): string => String(i).padStart(3, '0');
  const stdio = (mode: 'ok' | 'hang'): McpServerEntry => ({
    command: paths.nodePath,
    args: [paths.fixturePath, '--marker', paths.marker, '--mode', mode],
  });
  for (let i = 0; i < spec.healthy; i++) servers[`ok-${pad(i)}`] = stdio('ok');
  for (let i = 0; i < (spec.hang ?? 0); i++) servers[`hang-${pad(i)}`] = stdio('hang');
  for (let i = 0; i < (spec.missingBinary ?? 0); i++) {
    servers[`missing-${pad(i)}`] = {
      command: paths.missingCommand ?? 'mwd-measure-missing-binary',
      args: [],
    };
  }
  if ((spec.refusedHttp ?? 0) > 0 && !paths.refusedUrl) {
    throw new Error('refusedHttp servers need paths.refusedUrl');
  }
  for (let i = 0; i < (spec.refusedHttp ?? 0); i++) {
    servers[`refused-${pad(i)}`] = { type: 'http', url: paths.refusedUrl! };
  }
  if ((spec.http ?? 0) > 0 && !paths.httpUrl) throw new Error('http servers need paths.httpUrl');
  for (let i = 0; i < (spec.http ?? 0); i++) {
    servers[`http-${pad(i)}`] = { type: 'http', url: paths.httpUrl! };
  }
  return { mcpServers: servers };
}

export interface ProcEntry {
  pid: number;
  ppid: number;
  rssKb?: number;
  command?: string;
}

/** Parses `/proc/<pid>/stat`. The comm field may contain spaces and parentheses. */
export function parseProcStat(content: string): ProcEntry | null {
  const open = content.indexOf('(');
  const close = content.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const pid = Number(content.slice(0, open).trim());
  const rest = content
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  // rest[0] = state, rest[1] = ppid.
  const ppid = Number(rest[1]);
  if (!Number.isFinite(pid) || !Number.isFinite(ppid)) return null;
  return { pid, ppid, command: content.slice(open + 1, close) };
}

/** Parses `ps -A -o pid=,ppid=,rss=,command=` output (macOS and Linux). */
export function parsePsTable(text: string): ProcEntry[] {
  const out: ProcEntry[] = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), rssKb: Number(m[3]), command: m[4] });
  }
  return out;
}

/** All descendants of rootPid (not including rootPid). */
export function descendantsOf(rootPid: number, table: readonly ProcEntry[]): Set<number> {
  const children = new Map<number, number[]>();
  for (const e of table) {
    const list = children.get(e.ppid);
    if (list) list.push(e.pid);
    else children.set(e.ppid, [e.pid]);
  }
  const out = new Set<number>();
  const stack = [...(children.get(rootPid) ?? [])];
  while (stack.length) {
    const pid = stack.pop()!;
    if (out.has(pid) || pid === rootPid) continue;
    out.add(pid);
    stack.push(...(children.get(pid) ?? []));
  }
  return out;
}

/** VmRSS in kB from `/proc/<pid>/status`. */
export function parseVmRssKb(status: string): number | null {
  const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
  return m ? Number(m[1]) : null;
}

export interface InetConnect {
  family: 'inet' | 'inet6';
  address: string;
  port: number;
  loopback: boolean;
}

export interface NetworkSyscalls {
  inetSocketCalls: number;
  inetConnects: InetConnect[];
  unixConnects: number;
  externalConnects: number;
  loopbackConnects: number;
}

export function isLoopback(address: string): boolean {
  const a = address.toLowerCase();
  if (a === '::1' || a === 'localhost') return true;
  if (/^127\.\d+\.\d+\.\d+$/.test(a)) return true;
  if (/^::ffff:127\.\d+\.\d+\.\d+$/.test(a)) return true;
  return false;
}

/**
 * Parses `strace -f -e trace=socket,connect` output. Counts socket() calls for AF_INET and
 * AF_INET6, and every connect() with its address. Unfinished/resumed pairs keep the
 * arguments on the unfinished line, so each connect is counted once.
 */
export function parseStraceNetwork(log: string): NetworkSyscalls {
  let inetSocketCalls = 0;
  let unixConnects = 0;
  const inetConnects: InetConnect[] = [];
  for (const line of log.split('\n')) {
    if (line.includes('resumed>')) continue;
    if (/\bsocket\(AF_INET6?\b/.test(line)) inetSocketCalls++;
    if (!/\bconnect\(/.test(line)) continue;
    if (line.includes('sa_family=AF_UNIX') || line.includes('sa_family=AF_LOCAL')) {
      unixConnects++;
      continue;
    }
    const v4 =
      /sa_family=AF_INET,\s*sin_port=htons\((\d+)\),\s*sin_addr=inet_addr\("([^"]+)"\)/.exec(line);
    if (v4) {
      const address = v4[2]!;
      inetConnects.push({
        family: 'inet',
        address,
        port: Number(v4[1]),
        loopback: isLoopback(address),
      });
      continue;
    }
    const v6 =
      /sa_family=AF_INET6,\s*sin6_port=htons\((\d+)\).*?inet_pton\(AF_INET6,\s*"([^"]+)"/.exec(
        line,
      );
    if (v6) {
      const address = v6[2]!;
      inetConnects.push({
        family: 'inet6',
        address,
        port: Number(v6[1]),
        loopback: isLoopback(address),
      });
    }
  }
  const loopbackConnects = inetConnects.filter((c) => c.loopback).length;
  return {
    inetSocketCalls,
    inetConnects,
    unixConnects,
    loopbackConnects,
    externalConnects: inetConnects.length - loopbackConnects,
  };
}

/** Entries present after but not before (relative paths). */
export function addedEntries(before: readonly string[], after: readonly string[]): string[] {
  const seen = new Set(before);
  return after.filter((p) => !seen.has(p)).sort();
}

export interface HarnessArgs {
  out?: string;
  repeats: number;
  coldRepeats: number;
  dropCaches: boolean;
  quick: boolean;
  only?: string[];
}

export function parseHarnessArgs(argv: readonly string[]): HarnessArgs {
  const out: HarnessArgs = { repeats: 5, coldRepeats: 3, dropCaches: false, quick: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out' && argv[i + 1]) out.out = argv[++i];
    else if (a === '--repeats' && argv[i + 1]) out.repeats = positiveInt(argv[++i]!, '--repeats');
    else if (a === '--cold-repeats' && argv[i + 1]) {
      out.coldRepeats = positiveInt(argv[++i]!, '--cold-repeats', true);
    } else if (a === '--drop-caches') out.dropCaches = true;
    else if (a === '--quick') out.quick = true;
    else if (a === '--only' && argv[i + 1]) out.only = argv[++i]!.split(',').filter(Boolean);
    else throw new Error(`Unknown or incomplete argument: ${a}`);
  }
  if (out.quick) {
    out.repeats = Math.min(out.repeats, 2);
    out.coldRepeats = Math.min(out.coldRepeats, 1);
  }
  return out;
}

function positiveInt(raw: string, flag: string, allowZero = false): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < (allowZero ? 0 : 1)) {
    throw new Error(`${flag} needs a ${allowZero ? 'non-negative' : 'positive'} integer`);
  }
  return n;
}
