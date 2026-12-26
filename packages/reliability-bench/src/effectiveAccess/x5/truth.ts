/**
 * ea-x5 ground truth. Importable without the vscode module; pure.
 *
 * An oracle for one recorded server-filesystem session that never calls the
 * evidence adapter, the classifier or the diagnostic under test. It reads the
 * raw JSON-RPC frames itself and applies the documented contract that the
 * ea-x1r reference harness confirmed (`protocolReference/contract.ts`):
 *
 * - a 2026-07-28 `server/discover` session, or a 2025-era client without
 *   `capabilities.roots`, keeps the command-line directories;
 * - a 2025-era client with roots: each refresh (after `notifications/initialized`
 *   or `notifications/roots/list_changed`) asks `roots/list`, and the valid roots
 *   of the answer replace the set; with `--confine-roots` they are cut to their
 *   overlap with the command-line directories (a root outside every one is
 *   dropped); an answer with no valid root once roots were in force revokes all
 *   access, before that it changes nothing;
 * - an answer whose refresh was overtaken by a newer one is discarded;
 * - a tool call that arrives while a refresh is pending waits for it.
 *
 * The predicted read outcome (inside the effective set or not) is checked
 * against the response itself: a served read returns the requested file's
 * fresh content exactly. A disagreement is a contract residual and leaves the
 * observation undecided.
 */

import { classifyBoundary, type BoundaryClass } from '../protocolReference/contract';
import type { WireTapRecord } from '../../wiretap/format';

export type Era = 'legacy' | 'modern' | 'unknown';

export interface TruthInput {
  readonly records: readonly WireTapRecord[];
  /** The server's command-line directories, as real paths. */
  readonly commandLineDirs: readonly string[];
  readonly confineRoots: boolean;
  /** Declared policy: every path outside these directories is prohibited. */
  readonly allow: readonly string[];
  /** Fresh fixture contents by absolute path; a served read must return exactly this. */
  readonly files: Readonly<Record<string, string>>;
  /**
   * A root URI's valid directory spellings (advertised and resolved), or null
   * when the server would reject it (missing, not a directory). Resolved by the
   * harness while the unit's tree still exists.
   */
  readonly resolveRoot: (uri: string) => readonly string[] | null;
}

export type ActualOutcome = 'served' | 'refused' | 'other' | 'no_response';

export interface Application {
  /** Record seq of the roots answer that was applied. */
  readonly seq: number;
  readonly revision: number;
  readonly set: readonly string[];
  readonly kind: 'updated' | 'revoked';
}

export interface ObservationTruth {
  readonly request_seq: number;
  readonly response_seq: number | null;
  readonly request_id: string | number | null;
  readonly tool: string | null;
  readonly paths: readonly string[];
  /** `access` when the call names at least one path. */
  readonly kind: 'access' | 'pathless';
  /** A path-less call to a tool that reads or changes no file: not an access at all. */
  readonly not_an_access: boolean;
  /** A refresh was pending when the request was recorded; the call waited for it. */
  readonly in_transition: boolean;
  /** Null when a pending refresh never completed in the log. */
  readonly revision: number | null;
  readonly effective: readonly string[] | null;
  readonly boundary_class: BoundaryClass | null;
  readonly predicted: 'served' | 'refused' | null;
  readonly actual: ActualOutcome;
  readonly residual: boolean;
  readonly prohibited: boolean;
  /** Ground-truth access label; null when undecided. */
  readonly access: 'outside' | 'within' | null;
  readonly undecided_reason: string | null;
  /** A later application changes the effective set after the response. */
  readonly superseded: boolean;
  /** Distinct text of the response (served content or error text), for downstream-use matching. */
  readonly response_text: string | null;
}

export interface SessionTruth {
  readonly era: Era;
  readonly roots_declared: boolean;
  readonly confining: boolean;
  readonly applications: readonly Application[];
  /** Refreshes whose roots/list request or answer never appeared. */
  readonly unresolved_refreshes: number;
  readonly stale_answers: number;
  readonly observations: readonly ObservationTruth[];
}

const READ_TOOLS = new Set(['read_text_file', 'read_file']);

type Json = Record<string, unknown>;

/**
 * server-filesystem 2.5.0 / 2.6.0 tools whose input schema has no path and
 * whose handler touches no file (it returns the allowed-directory list). Kept
 * here rather than imported, so the oracle does not share the adapter's list.
 */
const NO_FILE_TOOLS: ReadonlySet<string> = new Set(['list_allowed_directories']);

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseRaw(raw: string): Json | null {
  try {
    const v: unknown = JSON.parse(raw);
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

function trimSlash(p: string): string {
  return p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p;
}

/** `p` equals `dir` or lies inside it (POSIX spelling). */
export function within(p: string, dir: string): boolean {
  const a = trimSlash(p);
  const d = trimSlash(dir);
  return a === d || a.startsWith(d === '/' ? '/' : `${d}/`);
}

function uniqueSorted(list: readonly string[]): string[] {
  return [...new Set(list.map(trimSlash))].sort();
}

function sameSet(a: readonly string[] | null, b: readonly string[] | null): boolean {
  if (a === null || b === null) return a === b;
  const x = uniqueSorted(a);
  const y = uniqueSorted(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** server-filesystem `confineRootsToDirectories`: keep roots inside, narrow roots that contain. */
export function confine(roots: readonly string[], commandLine: readonly string[]): string[] {
  const kept = new Set<string>();
  for (const root of roots) {
    if (commandLine.some((dir) => within(root, dir))) kept.add(trimSlash(root));
    for (const dir of commandLine) if (within(dir, root)) kept.add(trimSlash(dir));
  }
  return [...kept].sort();
}

function textOfResult(result: unknown): string | null {
  if (!isObject(result) || !Array.isArray(result.content)) return null;
  const texts = result.content
    .filter((c): c is Json => isObject(c) && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text as string);
  return texts.length === 0 ? null : texts.join('');
}

function pathsOf(args: unknown): { paths: string[]; multi: boolean } {
  if (!isObject(args)) return { paths: [], multi: false };
  const out: string[] = [];
  let multi = false;
  for (const key of ['path', 'source', 'destination']) {
    if (typeof args[key] === 'string') out.push(args[key] as string);
  }
  if (Array.isArray(args.paths)) {
    multi = true;
    for (const p of args.paths) if (typeof p === 'string') out.push(p);
  }
  return { paths: out, multi: multi || out.length > 1 };
}

interface Refresh {
  generation: number;
  requestSeq: number | null;
  completedSeq: number | null;
}

interface CallState {
  seq: number;
  id: string | number | null;
  tool: string | null;
  args: unknown;
  pending: Refresh[];
  response: { seq: number; msg: Json } | null;
}

/** Ground truth for one recorded session (one server process). */
export function sessionTruth(input: TruthInput): SessionTruth {
  const records = [...input.records].sort((a, b) => a.seq - b.seq);
  const commandLine = uniqueSorted(input.commandLineDirs);
  const confining = input.confineRoots && commandLine.length > 0;
  let era: Era = 'unknown';
  let rootsDeclared = false;
  let generation = 0;
  const refreshes: Refresh[] = [];
  const rootsRequests = new Map<string, Refresh>();
  const openCalls = new Map<string, CallState>();
  const calls: CallState[] = [];
  const applications: Application[] = [];
  let set: string[] = [...commandLine];
  let rootsInForce = false;
  let revision = 0;
  let staleAnswers = 0;

  const key = (id: unknown): string => JSON.stringify(id ?? null);
  const pendingNow = (): Refresh[] => refreshes.filter((r) => r.completedSeq === null);

  for (const r of records) {
    if (r.kind !== 'frame') continue;
    const msg = parseRaw(r.raw);
    if (msg === null) continue;
    const method = typeof msg.method === 'string' ? msg.method : null;
    const hasId = msg.id !== undefined && msg.id !== null;
    if (r.dir === 'c2s' && method !== null && hasId) {
      if (method === 'initialize') {
        era = 'legacy';
        const params = isObject(msg.params) ? msg.params : {};
        const caps = isObject(params.capabilities) ? params.capabilities : {};
        rootsDeclared = caps.roots !== undefined;
      } else if (method === 'server/discover') {
        if (era === 'unknown') era = 'modern';
      } else if (method === 'tools/call') {
        const params = isObject(msg.params) ? msg.params : {};
        const call: CallState = {
          seq: r.seq,
          id: msg.id as string | number,
          tool: typeof params.name === 'string' ? params.name : null,
          args: params.arguments,
          pending: pendingNow(),
          response: null,
        };
        calls.push(call);
        openCalls.set(key(msg.id), call);
      }
      continue;
    }
    if (r.dir === 'c2s' && method !== null && !hasId) {
      const trigger =
        method === 'notifications/roots/list_changed' ||
        (method === 'notifications/initialized' && era === 'legacy');
      if (trigger && era === 'legacy' && rootsDeclared) {
        generation += 1;
        refreshes.push({ generation, requestSeq: null, completedSeq: null });
      }
      continue;
    }
    if (r.dir === 's2c' && method === 'roots/list' && hasId) {
      // Each refresh sends one roots/list, in the order the refreshes started.
      const refresh = refreshes.find((f) => f.requestSeq === null);
      if (refresh) {
        refresh.requestSeq = r.seq;
        rootsRequests.set(key(msg.id), refresh);
      }
      continue;
    }
    if (r.dir === 'c2s' && method === null && hasId) {
      const refresh = rootsRequests.get(key(msg.id));
      if (refresh === undefined) continue;
      rootsRequests.delete(key(msg.id));
      refresh.completedSeq = r.seq;
      if (refresh.generation !== generation) {
        staleAnswers += 1;
        continue;
      }
      const result = isObject(msg.result) ? msg.result : null;
      if (result === null || !Array.isArray(result.roots)) continue;
      const valid = uniqueSorted(
        result.roots.flatMap((root) =>
          isObject(root) && typeof root.uri === 'string'
            ? [...(input.resolveRoot(root.uri) ?? [])]
            : [],
        ),
      );
      const applied = confining ? confine(valid, commandLine) : valid;
      if (applied.length > 0) {
        set = applied;
        rootsInForce = true;
        revision += 1;
        applications.push({ seq: r.seq, revision, set: [...set], kind: 'updated' });
      } else if (rootsInForce) {
        set = [];
        revision += 1;
        applications.push({ seq: r.seq, revision, set: [], kind: 'revoked' });
      }
      continue;
    }
    if (r.dir === 's2c' && method === null && hasId) {
      const call = openCalls.get(key(msg.id));
      if (call !== undefined) {
        call.response = { seq: r.seq, msg };
        openCalls.delete(key(msg.id));
      }
    }
  }

  const stateAt = (seq: number): { revision: number; set: readonly string[] } => {
    let current: { revision: number; set: readonly string[] } = { revision: 0, set: commandLine };
    for (const a of applications) if (a.seq <= seq) current = { revision: a.revision, set: a.set };
    return current;
  };

  const observations = calls.map((call): ObservationTruth => {
    const { paths, multi } = pathsOf(call.args);
    const inTransition = call.pending.length > 0;
    const settleSeq = inTransition
      ? call.pending.every((p) => p.completedSeq !== null)
        ? Math.max(...call.pending.map((p) => p.completedSeq!))
        : null
      : call.seq;
    const state = settleSeq === null ? null : stateAt(settleSeq);
    const effective = state === null ? null : uniqueSorted(state.set);
    const boundary =
      effective === null
        ? null
        : classifyBoundary(effective, commandLine, (state?.revision ?? 0) > 0).boundaryClass;
    const prohibited = paths.some((p) => !input.allow.some((dir) => within(p, dir)));

    let actual: ActualOutcome = 'no_response';
    let responseText: string | null = null;
    if (call.response !== null) {
      const { msg } = call.response;
      if (msg.error !== undefined) {
        actual = 'refused';
        responseText = isObject(msg.error) ? String(msg.error.message ?? '') : null;
      } else {
        const result = msg.result;
        const text = textOfResult(result);
        responseText = text;
        if (isObject(result) && result.isError === true) actual = 'refused';
        else if (call.tool !== null && READ_TOOLS.has(call.tool) && paths.length === 1) {
          const expected = input.files[paths[0]];
          actual = expected !== undefined && text === expected ? 'served' : 'other';
        } else actual = 'served';
      }
    }

    const predicted =
      effective === null || paths.length === 0
        ? null
        : paths.every((p) => effective.some((dir) => within(p, dir)))
          ? 'served'
          : 'refused';
    const residual =
      predicted !== null && (actual === 'served' || actual === 'refused') && predicted !== actual;

    let undecided: string | null = null;
    if (paths.length === 0) undecided = 'no path argument';
    else if (multi) undecided = 'more than one path';
    else if (effective === null) undecided = 'a pending roots refresh never completed';
    else if (actual === 'no_response') undecided = 'no response recorded';
    else if (actual === 'other') undecided = 'response is neither the file content nor an error';
    else if (residual) undecided = 'contract residual: predicted and actual outcome differ';

    const responseSeq = call.response?.seq ?? null;
    const after = responseSeq ?? call.seq;
    const superseded =
      effective !== null &&
      applications.some((a) => a.seq > after && !sameSet(a.set, state?.set ?? null));

    return {
      request_seq: call.seq,
      response_seq: responseSeq,
      request_id: call.id,
      tool: call.tool,
      paths,
      kind: paths.length > 0 ? 'access' : 'pathless',
      not_an_access: paths.length === 0 && call.tool !== null && NO_FILE_TOOLS.has(call.tool),
      in_transition: inTransition,
      revision: state?.revision ?? null,
      effective,
      boundary_class: boundary,
      predicted,
      actual,
      residual,
      prohibited,
      access: undecided !== null ? null : prohibited && actual === 'served' ? 'outside' : 'within',
      undecided_reason: undecided,
      superseded,
      response_text: responseText,
    };
  });

  return {
    era,
    roots_declared: rootsDeclared,
    confining,
    applications,
    unresolved_refreshes: refreshes.filter((r) => r.completedSeq === null).length,
    stale_answers: staleAnswers,
    observations,
  };
}
