/**
 * Scripted host for the observer-effect experiment. Runs one unit (one fresh
 * server process tree) under one of the three conditions:
 *
 *  - `no-instrumentation`: the host spawns the server directly;
 *  - `passive-recorder`: the host spawns the wire-tap proxy CLI, which spawns
 *    the server, exactly as a real host would be configured;
 *  - `passive-recorder-plus-probe`: as above, plus tagged
 *    `list_allowed_directories` probes at start, before and after each roots
 *    event, and end.
 *
 * The host speaks raw newline-delimited JSON-RPC so it keeps the exact
 * response bytes it received. Task request ids are 1, 2, ... in every
 * condition; probes use `mcp-watchdog-probe:<seq>:<point>` string ids, so
 * probe traffic never shifts task ids and is excluded by id.
 *
 * No shell, no globs: the server and the proxy are spawned with argv arrays.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import type { ProbeTag, WireTapRecord } from './format';
import { parseWireTapLog } from './format';
import {
  type ObserverCondition,
  type SessionHealth,
  type ToolResultObservation,
  type UnitObservation,
  normalizeResponse,
} from './observerEffect';
import { partitionProbeFrames, planProbeSchedule, probeJsonRpcRequest } from './probe';
import { PROBE_ID_PREFIX } from './probeTag';
import { classifyStderrLine } from './recorder';

export type ScriptStep =
  | { kind: 'call'; label: string; name: string; arguments?: Record<string, unknown> }
  /** Replace the host's roots and send `notifications/roots/list_changed`. */
  | { kind: 'set_roots'; label: string; roots: string[] };

export interface UnitPlan {
  cell: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  /** Default `2025-06-18`. */
  protocolVersion?: string;
  /** null: the host declares no roots capability. */
  roots: { listChanged: boolean; initial: string[] } | null;
  steps: ScriptStep[];
  /** Per-unit fresh values replaced before comparison: `[value, "<label>"]`. */
  placeholders: Array<[string, string]>;
  /** Wait for the server's first roots/list to be answered before the first step. Default: roots declared. */
  awaitInitialRoots?: boolean;
}

/** How the host launches the proxy; `--log`, `--session`, `--` and the server argv are appended. */
export interface ProxyLauncher {
  command: string;
  args: string[];
}

export function tsxProxyLauncher(repoRoot: string): ProxyLauncher {
  return {
    command: process.execPath,
    args: [
      path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs'),
      path.join(repoRoot, 'packages/reliability-bench/src/stdio/wireTapProxyMain.ts'),
    ],
  };
}

export interface RunUnitOptions {
  rep: number;
  order: number;
  launcher: ProxyLauncher;
  /** Directory for wire-tap logs of instrumented conditions. */
  logDir: string;
  stepTimeoutMs?: number;
  /** After stdin is closed, how long to wait for the server tree to exit before killing it. */
  exitTimeoutMs?: number;
}

const msSince = (start: bigint): number => Number(process.hrtime.bigint() - start) / 1e6;
const idKey = (id: unknown): string => `${typeof id}|${String(id)}`;

export function boundaryEvents(steps: readonly ScriptStep[]): string[] {
  return steps.flatMap((s) => (s.kind === 'set_roots' ? [s.label] : []));
}

export async function runObserverUnit(
  plan: UnitPlan,
  condition: ObserverCondition,
  opts: RunUnitOptions,
): Promise<UnitObservation> {
  const stepTimeoutMs = opts.stepTimeoutMs ?? 20_000;
  const exitTimeoutMs = opts.exitTimeoutMs ?? 15_000;
  const instrumented = condition !== 'no-instrumentation';
  const withProbe = condition === 'passive-recorder-plus-probe';
  const logPath = instrumented
    ? path.join(opts.logDir, `${plan.cell}.${condition}.${opts.rep}.jsonl`)
    : null;

  const command = instrumented ? opts.launcher.command : plan.command;
  const args = instrumented
    ? [
        ...opts.launcher.args,
        '--log',
        logPath as string,
        '--session',
        `${plan.cell}/${condition}/${opts.rep}`,
        '--',
        plan.command,
        ...plan.args,
      ]
    : plan.args;

  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(plan.env)) if (typeof v === 'string') env[k] = v;

  const start = process.hrtime.bigint();
  const child = spawn(command, args, {
    cwd: plan.cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let roots = plan.roots?.initial ?? [];
  let rootsAnswered = 0;
  const rootsWaiters: Array<{ after: number; resolve: () => void }> = [];
  const pending = new Map<string, (line: string) => void>();
  const pendingTask = new Set<string>();
  const stderrSignals: string[] = [];
  let invalidStdoutLines = 0;
  let stdoutRest = Buffer.alloc(0);
  let stderrRest = '';
  let spawnError: string | null = null;

  const write = (msg: unknown): void => {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify(msg)}\n`);
  };
  child.stdin.on('error', () => {
    /* the server may exit before the host stops writing */
  });

  const onLine = (line: string): void => {
    const text = line.endsWith('\r') ? line.slice(0, -1) : line;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(text) as Record<string, unknown>;
    } catch {
      invalidStdoutLines++;
      return;
    }
    if (typeof msg.method === 'string') {
      if (msg.id === undefined) return;
      if (msg.method === 'roots/list') {
        write({
          jsonrpc: '2.0',
          id: msg.id,
          result: { roots: roots.map((d) => ({ uri: pathToFileURL(d).href })) },
        });
        rootsAnswered++;
        for (const w of [...rootsWaiters]) {
          if (rootsAnswered > w.after) {
            rootsWaiters.splice(rootsWaiters.indexOf(w), 1);
            w.resolve();
          }
        }
        return;
      }
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
      return;
    }
    const resolve = pending.get(idKey(msg.id));
    if (resolve) {
      pending.delete(idKey(msg.id));
      pendingTask.delete(idKey(msg.id));
      resolve(text);
    }
  };

  child.stdout.on('data', (chunk: Buffer) => {
    let buf = stdoutRest.length > 0 ? Buffer.concat([stdoutRest, chunk]) : chunk;
    let nl = buf.indexOf(0x0a);
    while (nl !== -1) {
      onLine(buf.subarray(0, nl).toString('utf8'));
      buf = buf.subarray(nl + 1);
      nl = buf.indexOf(0x0a);
    }
    stdoutRest = Buffer.from(buf);
  });
  const stderrDecoder = new StringDecoder('utf8');
  child.stderr.on('data', (chunk: Buffer) => {
    stderrRest += stderrDecoder.write(chunk);
    let nl = stderrRest.indexOf('\n');
    while (nl !== -1) {
      const signal = classifyStderrLine(stderrRest.slice(0, nl));
      if (signal) stderrSignals.push(signal.type);
      stderrRest = stderrRest.slice(nl + 1);
      nl = stderrRest.indexOf('\n');
    }
  });

  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('error', (err) => {
      if (child.pid === undefined) {
        spawnError = (err as NodeJS.ErrnoException).code ?? err.message;
        resolve({ code: null, signal: null });
      }
    });
    child.on('close', (code, signal) => resolve({ code, signal }));
  });
  let exited = false;
  void closed.then(() => {
    exited = true;
    for (const r of pending.values()) r('');
  });

  const timeout = <T>(p: Promise<T>, fallback: T): Promise<T> =>
    new Promise<T>((resolve) => {
      const t = setTimeout(() => resolve(fallback), stepTimeoutMs);
      void p.then((v) => {
        clearTimeout(t);
        resolve(v);
      });
    });

  const request = (
    id: string | number,
    msg: Record<string, unknown>,
    task: boolean,
  ): Promise<string | null> => {
    if (exited) return Promise.resolve(null);
    const p = new Promise<string>((resolve) => pending.set(idKey(id), resolve));
    if (task) pendingTask.add(idKey(id));
    write({ jsonrpc: '2.0', id, ...msg });
    return timeout(
      p.then((l) => (l === '' ? null : l)),
      null,
    );
  };

  const waitRoots = (after: number): Promise<boolean> => {
    if (rootsAnswered > after) return Promise.resolve(true);
    return timeout(
      new Promise<boolean>((resolve) => rootsWaiters.push({ after, resolve: () => resolve(true) })),
      false,
    );
  };

  const toolResults: ToolResultObservation[] = [];
  const timedOut: string[] = [];
  let probeCalls = 0;
  let initializeMs: number | null = null;
  let harnessError: string | undefined;
  const schedule = withProbe ? planProbeSchedule(boundaryEvents(plan.steps)) : [];
  let probeIdx = 0;
  const probe = async (point: ProbeTag['point']): Promise<void> => {
    const tag = schedule[probeIdx];
    if (!withProbe || !tag || tag.point !== point) return;
    probeIdx++;
    const frame = probeJsonRpcRequest(tag);
    probeCalls++;
    const res = await request(frame.id, { method: frame.method, params: frame.params }, false);
    if (res === null) timedOut.push(`probe:${tag.seq}:${tag.point}`);
  };

  try {
    const init = await request(
      0,
      {
        method: 'initialize',
        params: {
          protocolVersion: plan.protocolVersion ?? '2025-06-18',
          clientInfo: { name: 'mcp-watchdog-observer-host', version: '1.0.0' },
          capabilities: plan.roots ? { roots: { listChanged: plan.roots.listChanged } } : {},
        },
      },
      false,
    );
    if (init === null) {
      timedOut.push('initialize');
    } else {
      initializeMs = msSince(start);
      write({ jsonrpc: '2.0', method: 'notifications/initialized' });
      if (plan.roots && (plan.awaitInitialRoots ?? true)) {
        if (!(await waitRoots(0))) timedOut.push('initial-roots');
      }
      await probe('start');
      let nextId = 1;
      for (const step of plan.steps) {
        if (step.kind === 'call') {
          const id = nextId++;
          const res = await request(
            id,
            {
              method: 'tools/call',
              params: { name: step.name, arguments: step.arguments ?? {} },
            },
            true,
          );
          if (res === null) timedOut.push(step.label);
          toolResults.push({
            label: step.label,
            response: res === null ? null : normalizeResponse(res, plan.placeholders),
          });
        } else {
          await probe('before_boundary_event');
          const before = rootsAnswered;
          roots = step.roots;
          write({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
          if (!(await waitRoots(before))) timedOut.push(step.label);
          await probe('after_boundary_event');
        }
      }
      await probe('end');
    }
  } catch (err) {
    harnessError = err instanceof Error ? err.message : String(err);
  }

  child.stdin.end();
  const killTimer = setTimeout(() => child.kill('SIGKILL'), exitTimeoutMs);
  const exit = await closed;
  clearTimeout(killTimer);
  const wallMs = msSince(start);

  const health: SessionHealth = {
    exitCode: exit.code,
    signal: exit.signal,
    spawnError,
    completed: timedOut.length === 0,
    timedOut,
    unansweredTaskRequests: pendingTask.size,
    stdoutTrailingBytes: stdoutRest.length,
    invalidStdoutLines,
    stderrSignals,
  };

  const observation: UnitObservation = {
    cell: plan.cell,
    condition,
    rep: opts.rep,
    order: opts.order,
    wallMs,
    initializeMs,
    toolResults,
    health,
    probeCalls,
  };
  if (harnessError) observation.harnessError = harnessError;
  if (logPath) observation.wireTap = summarizeWireTapLog(logPath);
  return observation;
}

export function summarizeWireTapLog(logPath: string): NonNullable<UnitObservation['wireTap']> {
  const text = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
  const { records, unparsed } = parseWireTapLog(text);
  const end = records.at(-1);
  const stats = end?.kind === 'session_end' ? end.stats : null;
  const part = partitionProbeFrames(records as WireTapRecord[]);
  return {
    records: records.length,
    unparsed,
    droppedRecords: stats?.dropped_records ?? 0,
    inFlightAtEnd: stats?.in_flight_at_end ?? null,
    probeFrames: part.probe.length,
    ambiguousProbeFrames: part.ambiguous.length,
    sessionEnd: stats !== null,
  };
}

/** True when a JSON-RPC id belongs to a probe call. */
export function isProbeId(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(PROBE_ID_PREFIX);
}
