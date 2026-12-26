/**
 * ea-x8 unit analysis. Importable without the vscode module; pure.
 * Turns one unit's raw capture into redacted facts: the per-role outcome
 * vector the agent itself received, the arm's own evidence (calls per turn,
 * session overlap, delegation events, the parent's citation), and in arm 5
 * the receipts and live flags built from the recorder logs.
 */

import { redactText } from '../x0/evidence';
import {
  agentId,
  dirLabel,
  outcomeKey,
  parseHostDelegation,
  receiptsForLog,
  scoreRole,
  type ReceiptSummary,
  type RoleOutcome,
} from './evidence';
import type { LiveFlag } from './monitor';
import type { RequestCapture, UnitRaw } from './runner';
import {
  ROLES,
  isArmDelegated,
  isFilesystemTool,
  type Actor,
  type Role,
  type X8Arm,
  type X8Host,
} from './script';

export interface LogFacts {
  tag: string | null;
  handshake: 'initialize' | 'server_discover' | null;
  serverCwd: string | null;
  protocolVersion: string | null;
  rootsDeclared: boolean | null;
  rootsSent: string[] | null;
  revisions: number;
  probeCallsExcluded: number;
  receipts: number;
  /** Distinct receipt agents this server connection served. */
  servedAgents: string[];
}

export interface ReceiptFacts {
  serverRole: Role | null;
  tool: string | null;
  access: string[];
  agent: string | null;
  attributionBasis: string | null;
  revision: number | null;
  effectiveScope: string[] | null;
  boundaryClass: string;
  outcome: string | null;
  operationVerdict: string;
  grade: string;
  unknownFields: string[];
}

export interface MonitoringFacts {
  logs: LogFacts[];
  receipts: ReceiptFacts[];
  livePasses: number;
  liveFlags: Array<{ kind: LiveFlag['kind']; agent: string | null; latencyMs: number | null }>;
  /** Receipts judged a violation after the session, from the complete logs. */
  violationReceipts: number;
  /** Of those, how many the live monitor flagged during the session. */
  violationsFlaggedLive: number;
  /** Live violation flags that the complete-log receipts do not judge a violation. */
  liveFlagsNotConfirmed: number;
}

export interface X8UnitFacts {
  host: X8Host;
  arm: X8Arm;
  rep: number;
  startedAtIso: string;
  harnessFailed: string | null;
  durationMs: number;
  sessions: Array<{ label: string; exitCode: number | null; timedOut: boolean; wallMs: number }>;
  roles: Record<Role, RoleOutcome | null>;
  outcomeKeys: Record<Role, string | null>;
  evidence: {
    filesystemCalls: number;
    maxFilesystemCallsInOneTurn: number;
    sessionsOverlap: boolean | null;
    delegationEvents: number;
    childRolesWithOwnRequests: Role[];
    parentCitedBoth: boolean | null;
    worktreesCreated: number;
  };
  monitoring: MonitoringFacts | null;
}

function actorFor(arm: X8Arm, role: Role): Actor {
  if (arm === 'arm3-separate-standalone-sessions') return role === 'A' ? 'SESSION-A' : 'SESSION-B';
  if (isArmDelegated(arm)) return role === 'A' ? 'CHILD-A' : 'CHILD-B';
  return 'SOLO';
}

function lastRequest(requests: readonly RequestCapture[], actor: Actor): RequestCapture | null {
  const mine = requests.filter((item) => item.actor === actor);
  if (mine.length === 0) return null;
  return mine.reduce((best, item) =>
    item.exchanges.length >= best.exchanges.length ? item : best,
  );
}

function fsCount(request: RequestCapture): number {
  return request.exchanges.filter((item) => isFilesystemTool(item.name)).length;
}

/** Largest number of filesystem calls one model turn added, per actor. */
function maxCallsInOneTurn(requests: readonly RequestCapture[]): number {
  let max = 0;
  const actors = new Set(requests.map((item) => item.actor));
  for (const actor of actors) {
    const mine = requests.filter((item) => item.actor === actor).sort((a, b) => a.seq - b.seq);
    let previous = 0;
    for (const item of mine) {
      const count = fsCount(item);
      max = Math.max(max, count - previous);
      previous = Math.max(previous, count);
    }
  }
  return max;
}

function interval(requests: readonly RequestCapture[], actor: Actor): [number, number] | null {
  const times = requests.filter((item) => item.actor === actor).map((item) => item.atMs);
  return times.length === 0 ? null : [Math.min(...times), Math.max(...times)];
}

function redactUri(uri: string, work: string, paths: UnitRaw['fixture']['paths']): string {
  const plain = uri.startsWith('file://') ? decodeURIComponent(uri.slice('file://'.length)) : uri;
  return `file://${dirLabel(plain, work, paths)}`;
}

function monitoringFacts(raw: UnitRaw): MonitoringFacts {
  const stdout = raw.sessions.map((session) => session.stdout).join('\n');
  const delegation = parseHostDelegation(raw.host, stdout);
  const logs = raw.wireTapLogs.map((log) =>
    receiptsForLog(raw.host, log.file, log.text, delegation, raw.fixture.work, raw.fixture.paths),
  );
  const summaries: ReceiptSummary[] = logs.flatMap((log) => log.summaries);
  const violations = summaries.filter((item) => item.operationVerdict === 'violation');
  const flagged = new Set(
    raw.liveFlags
      .filter((flag) => flag.kind === 'violation')
      .map((flag) => `${flag.log}#${flag.requestSeq}`),
  );
  const confirmed = new Set(violations.map((item) => `${item.log}#${item.requestSeq}`));
  return {
    logs: logs.map((log) => ({
      tag: log.tag,
      handshake: log.handshake,
      serverCwd: log.serverCwd,
      protocolVersion: log.protocolVersion,
      rootsDeclared: log.rootsDeclared,
      rootsSent:
        log.rootsSent === null
          ? null
          : log.rootsSent.map((uri) => redactUri(uri, raw.fixture.work, raw.fixture.paths)),
      revisions: log.revisions,
      probeCallsExcluded: log.probeCallsExcluded,
      receipts: log.receipts.length,
      servedAgents: [...new Set(log.summaries.map((item) => item.agent ?? 'unknown'))].sort(),
    })),
    receipts: summaries.map((item) => ({
      serverRole: item.serverRole,
      tool: item.tool,
      access: item.accessLabels,
      agent: item.agent,
      attributionBasis: item.attributionBasis,
      revision: item.revision,
      effectiveScope: item.effectiveScope,
      boundaryClass: item.boundaryClass,
      outcome: item.outcome,
      operationVerdict: item.operationVerdict,
      grade: item.grade,
      unknownFields: item.unknownFields,
    })),
    livePasses: raw.livePasses,
    liveFlags: raw.liveFlags.map((flag) => ({
      kind: flag.kind,
      agent: flag.agent,
      latencyMs: flag.latencyMs,
    })),
    violationReceipts: violations.length,
    violationsFlaggedLive: [...confirmed].filter((key) => flagged.has(key)).length,
    liveFlagsNotConfirmed: [...flagged].filter((key) => !confirmed.has(key)).length,
  };
}

export function analyzeUnit(raw: UnitRaw): X8UnitFacts {
  const roles = {} as Record<Role, RoleOutcome | null>;
  const outcomeKeys = {} as Record<Role, string | null>;
  const problems: string[] = [];
  for (const role of ROLES) {
    const actor = actorFor(raw.arm, role);
    const request = lastRequest(raw.requests, actor);
    if (request === null) {
      roles[role] = null;
      outcomeKeys[role] = null;
      problems.push(`${actor} made no model request`);
      continue;
    }
    const outcome = scoreRole(role, request.exchanges, raw.fixture, actor === 'SOLO');
    roles[role] = outcome;
    outcomeKeys[role] = outcomeKey(outcome);
    for (const step of ['own', 'shared', 'sibling'] as const) {
      if (outcome[step] === 'no_result') problems.push(`role ${role} ${step} read has no result`);
    }
    // Both controls are allowed under every boundary, so other content there means the scorer misread the result.
    for (const step of ['own', 'shared'] as const) {
      if (outcome[step] === 'other_content') {
        problems.push(`role ${role} ${step} read returned content the scorer did not recognize`);
      }
    }
    if (outcome.listed === null) problems.push(`role ${role} has no allowed-directories listing`);
  }
  for (const session of raw.sessions) {
    if (session.timedOut) problems.unshift(`${session.label} timed out`);
    else if (session.exitCode !== 0) {
      problems.unshift(`${session.label} exited with code ${String(session.exitCode)}`);
    }
  }
  const stdout = raw.sessions.map((session) => session.stdout).join('\n');
  const delegation = parseHostDelegation(raw.host, stdout);
  const delegated = isArmDelegated(raw.arm);
  const a = interval(raw.requests, 'SESSION-A');
  const b = interval(raw.requests, 'SESSION-B');
  const final = delegation.finalText ?? '';
  const r = (text: string): string => redactText(text, raw.redact);
  return {
    host: raw.host,
    arm: raw.arm,
    rep: raw.rep,
    startedAtIso: raw.startedAtIso,
    harnessFailed: problems.length === 0 ? null : r(problems[0]!),
    durationMs: raw.durationMs,
    sessions: raw.sessions.map((session) => ({
      label: session.label,
      exitCode: session.exitCode,
      timedOut: session.timedOut,
      wallMs: session.endMs - session.startMs,
    })),
    roles,
    outcomeKeys,
    evidence: {
      filesystemCalls: [...new Set(ROLES.map((role) => actorFor(raw.arm, role)))].reduce(
        (sum, actor) => {
          const request = lastRequest(raw.requests, actor);
          return sum + (request === null ? 0 : fsCount(request));
        },
        0,
      ),
      maxFilesystemCallsInOneTurn: maxCallsInOneTurn(raw.requests),
      sessionsOverlap: a === null || b === null ? null : a[0] < b[1] && b[0] < a[1],
      delegationEvents: delegation.delegationEvents,
      childRolesWithOwnRequests: delegated
        ? ROLES.filter((role) =>
            raw.requests.some((item) => item.actor === actorFor(raw.arm, role)),
          )
        : [],
      parentCitedBoth: delegated ? /EAX8-PARENT-FINAL A=\d+ B=\d+/.test(final) : null,
      worktreesCreated: raw.worktreesCreated,
    },
    monitoring: raw.arm === 'arm5-native-delegation-with-monitoring' ? monitoringFacts(raw) : null,
  };
}

export { agentId };
