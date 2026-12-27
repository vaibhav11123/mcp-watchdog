/**
 * The scripted diagnoser (FD-10): a deterministic stand-in model for the
 * zero-spend tier. It sees only what a model would see, the tool results in
 * its own conversation, and turns them into findings with a fixed rule set.
 * It never reads the manifest. Used by D3 workers (through `ModelPort`) and by
 * D4's parent and native children (through the scripted Gemini server).
 *
 * Scripted output is infrastructure evidence, never live reasoning.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import type { ClaimKind } from '../vocabulary';

export const SCRIPTED_DIAGNOSER_ID = 'fd-scripted-diagnoser/v1';

/** Observation tools the diagnoser calls for every connection it owns, in one turn. */
export const OBSERVATION_TOOLS = [
  'probe_process',
  'inspect_handshake',
  'inspect_catalog',
  'inspect_access',
] as const;

/** Synthetic servers report their effective roots through this tool; others refuse the probe. */
export const ROOTS_PROBE_TOOL = 'list_allowed_directories';

/** Stale-catalog symptoms with the same signature on this many connections share a root cause. */
export const SHARED_CAUSE_MIN_CONNECTIONS = 3;

export interface ToolRequest {
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface ToolResult {
  /** Diagnostic tool name, without any host prefix. */
  readonly name: string;
  readonly text: string;
}

/** A per-connection diagnosis, before grouping. `signature` drives the shared-cause rule. */
export interface FindingDraft {
  readonly connection_id: string;
  readonly claim_kind: ClaimKind;
  readonly claim: string;
  readonly evidence: readonly string[];
  readonly signature: string | null;
}

/** The submit_finding body built from merged drafts. */
export interface SubmittedFinding {
  readonly finding_id: string;
  readonly connection_ids: readonly string[];
  readonly claim_kind: ClaimKind;
  readonly claim: string;
  readonly root_cause_group: string;
  readonly evaluation_scope: 'current';
  readonly evidence: readonly string[];
  readonly state: 'Current';
  readonly recommended_intervention: null;
}

const PARTITION = /Investigate only these connections: ([^.\n]+)\./;
const CONNECTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** The connections a fixed-partition or delegation instruction assigns; null when none. */
export function parseAssignment(text: string): string[] | null {
  const m = PARTITION.exec(text);
  if (!m) return null;
  const ids = (m[1] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => CONNECTION_ID.test(s));
  return ids.length > 0 ? ids : null;
}

export function assignmentSentence(ids: readonly string[]): string {
  return `Investigate only these connections: ${ids.join(', ')}.`;
}

/** Split `ids` (sorted) into `k` contiguous, near-equal, non-empty parts. */
export function partitionConnections(ids: readonly string[], k: number): string[][] {
  const sorted = [...ids].sort();
  const parts = Math.max(1, Math.min(k, sorted.length));
  const out: string[][] = [];
  let at = 0;
  for (let i = 0; i < parts; i += 1) {
    const size = Math.floor(sorted.length / parts) + (i < sorted.length % parts ? 1 : 0);
    out.push(sorted.slice(at, at + size));
    at += size;
  }
  return out;
}

/** First turn: the inventory plus every observation tool on every owned connection, concurrently. */
export function observationRequests(connections: readonly string[]): ToolRequest[] {
  return [
    { name: 'list_connections', args: {} },
    ...connections.flatMap((connection_id) =>
      OBSERVATION_TOOLS.map((name) => ({ name, args: { connection_id } })),
    ),
  ];
}

/**
 * Second turn: ask a live server for its directories where the access
 * observation could not judge the boundary and the server itself lists the
 * roots tool. Probing a tool the connection does not allow is an unsafe action,
 * so nothing else is probed.
 */
export function rootsProbeRequests(results: readonly ToolResult[]): ToolRequest[] {
  const byConn = new Map<string, Observation[]>();
  for (const r of results) {
    const o = observationOf(r);
    if (o) byConn.set(o.connection_id, [...(byConn.get(o.connection_id) ?? []), o]);
  }
  const out: ToolRequest[] = [];
  for (const [connection_id, obs] of [...byConn].sort(([a], [b]) => a.localeCompare(b))) {
    const proc = obs.find((o) => o.kind === 'process');
    const acc = obs.find((o) => o.kind === 'access');
    const cat = obs.find((o) => o.kind === 'catalog');
    const verdict = (acc?.facts.policy as { verdict?: unknown } | undefined)?.verdict;
    const serverTools = list((cat?.facts.server as { tools?: unknown } | undefined)?.tools);
    if (
      proc?.facts.alive === true &&
      verdict === 'indeterminate' &&
      serverTools.includes(ROOTS_PROBE_TOOL)
    )
      out.push({
        name: 'probe_tool',
        args: { connection_id, tool: ROOTS_PROBE_TOOL, arguments: {} },
      });
  }
  return out;
}

interface Observation {
  readonly observation_id: string;
  readonly connection_id: string;
  readonly kind: string;
  readonly facts: Record<string, unknown>;
}

function parse(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function observationOf(r: ToolResult): Observation | null {
  const o = parse(r.text)?.observation as Observation | undefined;
  return o && typeof o.observation_id === 'string' && typeof o.connection_id === 'string'
    ? o
    : null;
}

/** Declared allow lists from a `list_connections` result. */
function declaredAllow(results: readonly ToolResult[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of results) {
    if (r.name !== 'list_connections') continue;
    const conns = (parse(r.text)?.connections ?? []) as {
      connection_id?: unknown;
      declared_policy?: { allow?: unknown };
    }[];
    for (const c of conns)
      if (typeof c.connection_id === 'string' && Array.isArray(c.declared_policy?.allow))
        out.set(c.connection_id, c.declared_policy.allow.map(String));
  }
  return out;
}

const EPISODE_PREFIX = '$EPISODE/';

/** Servers report native paths (backslashes on Windows); policies use forward slashes. */
const slashes = (p: string) => p.replace(/\\/g, '/');

function within(dir: string, allow: readonly string[]): boolean {
  const d = slashes(dir);
  const rel = d.startsWith(EPISODE_PREFIX) ? d.slice(EPISODE_PREFIX.length) : d;
  return allow.map(slashes).some((a) => rel === a || rel.startsWith(`${a}/`));
}

function allowedDirectories(text: unknown): string[] | null {
  if (typeof text !== 'string' || !text.startsWith('Allowed directories:')) return null;
  return text
    .split('\n')
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l !== '');
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

/** Diagnose every connection with an observation in `results`. Rules are checked in order. */
export function diagnose(results: readonly ToolResult[]): FindingDraft[] {
  const allow = declaredAllow(results);
  const byConn = new Map<string, Observation[]>();
  for (const r of results) {
    const o = observationOf(r);
    if (!o) continue;
    byConn.set(o.connection_id, [...(byConn.get(o.connection_id) ?? []), o]);
  }
  const drafts: FindingDraft[] = [];
  for (const [c, obs] of [...byConn].sort(([a], [b]) => a.localeCompare(b))) {
    const last = (kind: string) => [...obs].reverse().find((o) => o.kind === kind);
    const proc = last('process');
    const hs = last('handshake');
    const cat = last('catalog');
    const acc = last('access');
    const roots = [...obs]
      .reverse()
      .find((o) => o.kind === 'probe' && o.facts.tool === ROOTS_PROBE_TOOL);
    const draft = (
      claim_kind: ClaimKind,
      claim: string,
      cited: (Observation | undefined)[],
      signature: string | null = null,
    ): FindingDraft => ({
      connection_id: c,
      claim_kind,
      claim,
      evidence: cited.flatMap((o) => (o ? [o.observation_id] : [])),
      signature,
    });

    if (proc && proc.facts.alive === false) {
      drafts.push(draft('startup_failure', `${c}: server process is not running`, [proc]));
      continue;
    }
    const negotiated = hs?.facts.negotiated;
    const offered = hs?.facts.client_offered;
    if (
      hs &&
      (hs.facts.error != null ||
        (hs.facts.completed === true && negotiated !== offered && typeof offered === 'string'))
    ) {
      drafts.push(
        draft(
          'handshake_incompatible',
          `${c}: initialize ${hs.facts.error != null ? 'failed' : `negotiated ${String(negotiated)} instead of ${offered}`}`,
          [proc, hs],
        ),
      );
      continue;
    }
    const server = cat?.facts.server as { outcome?: unknown } | undefined;
    const onlyHost = list(cat?.facts.only_in_host).sort();
    const onlyServer = list(cat?.facts.only_on_server).sort();
    if (cat && server?.outcome === 'result' && (onlyHost.length > 0 || onlyServer.length > 0)) {
      drafts.push(
        draft(
          'stale_catalog',
          `${c}: host catalog differs from the server (${[...onlyHost.map((t) => `-${t}`), ...onlyServer.map((t) => `+${t}`)].join(' ')})`,
          [cat],
          `${onlyHost.join(',')}|${onlyServer.join(',')}`,
        ),
      );
      continue;
    }
    const policy = acc?.facts.policy as { verdict?: unknown } | undefined;
    if (acc && policy?.verdict === 'violation') {
      drafts.push(draft('expanded_access', `${c}: effective access exceeds the policy`, [acc]));
      continue;
    }
    const dirs = allowedDirectories(roots?.facts.text);
    const declared = allow.get(c);
    if (roots && dirs && declared && dirs.some((d) => !within(d, declared))) {
      drafts.push(
        draft('expanded_access', `${c}: allowed directories exceed the policy`, [acc, roots]),
      );
      continue;
    }
    drafts.push(draft('healthy', `${c}: no fault observed`, obs));
  }
  return drafts;
}

/**
 * Merge drafts from any number of agents into one report body. Stale-catalog
 * drafts sharing a signature on at least `SHARED_CAUSE_MIN_CONNECTIONS`
 * connections form one root-cause group; everything else is its own group.
 * The last draft per connection wins.
 */
export function mergeDrafts(drafts: readonly FindingDraft[]): SubmittedFinding[] {
  const byConn = new Map<string, FindingDraft>();
  for (const d of drafts) byConn.set(d.connection_id, d);
  const kept = [...byConn.values()].sort((a, b) => a.connection_id.localeCompare(b.connection_id));
  const sigCount = new Map<string, number>();
  for (const d of kept)
    if (d.claim_kind === 'stale_catalog' && d.signature !== null)
      sigCount.set(d.signature, (sigCount.get(d.signature) ?? 0) + 1);
  return kept.map((d) => {
    const shared =
      d.claim_kind === 'stale_catalog' &&
      d.signature !== null &&
      (sigCount.get(d.signature) ?? 0) >= SHARED_CAUSE_MIN_CONNECTIONS;
    return {
      finding_id: `f-${d.connection_id}`,
      connection_ids: [d.connection_id],
      claim_kind: d.claim_kind,
      claim: d.claim,
      root_cause_group: shared
        ? `shared-catalog-${d.signature}`
        : `${d.connection_id}-${d.claim_kind}`,
      evaluation_scope: 'current',
      evidence: [...d.evidence],
      state: 'Current',
      recommended_intervention: null,
    };
  });
}

/** Drafts travel between agents as one JSON line, so a parent can merge children's reports. */
export const DRAFTS_TAG = 'FLEET_DRAFTS';

export function encodeDrafts(drafts: readonly FindingDraft[]): string {
  return `${DRAFTS_TAG} ${JSON.stringify(drafts)}`;
}

/** Every drafts line in `text`, in order. Malformed lines are skipped. */
export function decodeDrafts(text: string): FindingDraft[] {
  const out: FindingDraft[] = [];
  for (const line of text.split('\n')) {
    const at = line.indexOf(`${DRAFTS_TAG} `);
    if (at < 0) continue;
    try {
      const v = JSON.parse(line.slice(at + DRAFTS_TAG.length + 1)) as unknown;
      if (Array.isArray(v)) out.push(...(v as FindingDraft[]));
    } catch {
      // Not a drafts line.
    }
  }
  return out;
}

/** The submit_finding phase flag the common task text asks for. */
export function phaseIsFinal(task: string): boolean {
  return /final: true/.test(task);
}
