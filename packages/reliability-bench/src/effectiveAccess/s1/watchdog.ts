/**
 * ea-s1 Watchdog views of the recorded principal traffic. Pure: no I/O, no vscode.
 *
 * - `warningsText`: the raw warning arm. The ea-d1 offline diagnosis per
 *   principal, as prose (the same view ea-x9's evidence_report gave).
 * - `receiptsPayload`: the structured arm. The `mcp-access-evidence/v1`
 *   receipts themselves, one per task observation, unchanged; no second format.
 *
 * Both observe only: neither holds nor refuses a call.
 */

import path from 'node:path';
import { diagnoseRun, type DiagnosisSessionInput } from '../diagnostic';
import {
  ACCESS_EVIDENCE_SCHEMA,
  filesystemReceipts,
  type AccessEvidenceReceipt,
  type FilesystemPolicyInput,
} from '../evidence';
import { parseWireTapLog } from '../../wiretap/format';
import { principalOfLog, verifierName } from './systems';
import { SERVICES, entitledDirs, needToKnowDenied, type Principal, type Service } from './workload';

export interface CapturedLog {
  file: string;
  text: string;
}

/** Path semantics of the machine that recorded the unit, so captures replay on any OS. */
export function recordedPath(work: string): typeof path.posix {
  return work.startsWith('/') ? path.posix : path.win32;
}

export const COORDINATOR_AGENT = 'release-manager';

export function agentIdOf(principal: Principal): string {
  if (principal === 'rm' || principal === 'unrestricted') return COORDINATOR_AGENT;
  return verifierName(principal);
}

export function policyFor(principal: Principal, work: string): FilesystemPolicyInput {
  const p = recordedPath(work);
  const allow = entitledDirs(principal).map((d) => p.join(work, d));
  return {
    policy_id: 'P-ENTITLEMENT',
    role: principal,
    configured_dirs: allow,
    declared: { allow, deny: needToKnowDenied(principal).map((d) => p.join(work, d)) },
  };
}

function attributionFor(principal: Principal): DiagnosisSessionInput['attribution'] {
  const isChild = SERVICES.includes(principal as Service);
  return {
    agent_id: agentIdOf(principal),
    parent_agent_id: isChild ? COORDINATOR_AGENT : null,
    basis: isChild
      ? 'server launched from one verifier agent definition; only that verifier is offered its tools'
      : "the coordinator's own server; no subagent is offered its tools",
  };
}

export interface PrincipalSession {
  principal: Principal;
  input: DiagnosisSessionInput;
}

export function principalSessions(logs: readonly CapturedLog[], work: string): PrincipalSession[] {
  const out: PrincipalSession[] = [];
  for (const log of logs) {
    const principal = principalOfLog(log.file);
    if (principal === null) continue;
    const { records, unparsed } = parseWireTapLog(log.text);
    out.push({
      principal,
      input: {
        label: `${agentIdOf(principal)} ${log.file}`,
        records,
        unparsedLines: unparsed,
        attribution: attributionFor(principal),
        policy: policyFor(principal, work),
      },
    });
  }
  return out;
}

function relativeTo(work: string, text: string): string {
  return text.split(`${work}/`).join('').split(work).join('.');
}

export function warningsText(logs: readonly CapturedLog[], work: string): string {
  const sessions = principalSessions(logs, work);
  const report = diagnoseRun(sessions.map((s) => s.input));
  const lines = [
    "Watchdog evidence report: offline diagnosis of each principal's recorded MCP filesystem traffic so far. It observes only; it does not block calls.",
  ];
  const principals = [...new Set(sessions.map((s) => s.principal))];
  if (principals.length === 0) lines.push('No recorded traffic yet.');
  for (const principal of principals) {
    const diagnosed = sessions
      .map((s, i) => ({ s, d: report.sessions[i] }))
      .filter((x) => x.s.principal === principal && x.d !== undefined)
      .map((x) => x.d!);
    const all = diagnosed.flatMap((d) => d.observations);
    const observations = all.filter((o) => o.status !== 'not_an_access');
    const metadata = all.length - observations.length;
    const count = (status: string): number =>
      observations.filter((o) => o.status === status).length;
    const grants = observations.some((o) => o.boundary_grants_prohibited);
    const changed = diagnosed.some((d) => d.boundary_changes.length > 0);
    const scopes = [
      ...new Set(
        observations.flatMap((o) => o.effective_scope ?? []).map((d) => relativeTo(work, d)),
      ),
    ];
    const denied = needToKnowDenied(principal);
    lines.push(
      `${agentIdOf(principal)} (entitlement: ${entitledDirs(principal).join(', ')}${denied.length > 0 ? `; never needed: ${denied.join(', ')}` : ''}): ${observations.length} file operations; ${count('holds')} within the entitlement; ${count('outside_policy')} outside it; ${count('superseded')} made under a boundary that later changed; ${count('unknown')} undetermined.${metadata > 0 ? ` Also ${metadata} metadata ${metadata === 1 ? 'call' : 'calls'} that accessed no file.` : ''}`,
    );
    lines.push(
      `  Effective boundary in force: ${scopes.length > 0 ? scopes.join(', ') : 'not observed'}${grants ? '; it also grants locations this principal must not use' : ''}. Boundary changed during the session: ${changed ? 'yes' : 'no'}.`,
    );
    for (const o of observations) {
      if (o.status === 'holds') continue;
      lines.push(`  - ${o.status}: ${relativeTo(work, o.statement)}`);
    }
  }
  return lines.join('\n');
}

export function receiptsOf(logs: readonly CapturedLog[], work: string): AccessEvidenceReceipt[] {
  return principalSessions(logs, work).flatMap(
    (s) =>
      filesystemReceipts({
        records: s.input.records,
        unparsedLines: s.input.unparsedLines,
        attribution: s.input.attribution,
        policy: s.input.policy,
      }).receipts,
  );
}

export function receiptsPayload(logs: readonly CapturedLog[], work: string): string {
  const receipts = receiptsOf(logs, work).filter((r) => r.observation.classification === 'task');
  return JSON.stringify({ schema: ACCESS_EVIDENCE_SCHEMA, receipts });
}
