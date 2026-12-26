/**
 * Effective-access diagnostic, Watchdog side (plan step
 * `ea-d1-watchdog-diagnostic`). The capability lives in the probe core
 * (`packages/reliability-bench/src/effectiveAccess/diagnostic`); this module
 * is the entry Watchdog surfaces will import, plus the one-line summaries
 * they show. Not wired into the extension yet.
 *
 * Must stay importable without the `vscode` module, with no runtime
 * dependency beyond Node built-ins.
 */

import type {
  DiagnosisReport,
  LiveFlag,
} from '../packages/reliability-bench/src/effectiveAccess/diagnostic/index';

export {
  DIAGNOSIS_SCHEMA,
  DIAGNOSTIC_MODES,
  LiveAccessMonitor,
  OBSERVATION_STATUSES,
  createMonitoredSink,
  diagnoseRun,
  diagnoseSession,
  modeSupports,
  parseDiagnosticSessionConfig,
  validateDiagnosticSessionConfig,
  type BoundaryChange,
  type BoundarySince,
  type DiagnoseOptions,
  type DiagnosisReport,
  type DiagnosisSessionInput,
  type DiagnosticMode,
  type DiagnosticModeId,
  type DiagnosticSessionConfig,
  type LiveDisagreement,
  type LiveFlag,
  type LiveFlagKind,
  type LiveMonitorOptions,
  type LiveMonitorResult,
  type LiveSessionConfig,
  type ObservationDiagnosis,
  type ObservationStatus,
  type SessionDiagnosis,
} from '../packages/reliability-bench/src/effectiveAccess/diagnostic/index';

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** One line for a diagnosis report: findings first, and no conclusion when the evidence is incomplete. */
export function diagnosisHeadline(report: DiagnosisReport): string {
  const c = report.counts;
  const total = c.outside_policy + c.superseded + c.unknown + c.holds + c.not_an_access;
  if (total === 0) return 'Effective access: no tool calls recorded.';
  const parts: string[] = [];
  const accesses = total - c.not_an_access;
  if (c.outside_policy > 0) {
    parts.push(`${plural(c.outside_policy, 'observation')} outside the declared policy`);
  }
  if (c.superseded > 0) {
    parts.push(
      `${plural(c.superseded, 'observation')} made under a boundary that has since changed`,
    );
  }
  if (c.unknown > 0) parts.push(`${c.unknown} not established from the evidence`);
  if (parts.length === 0 && accesses > 0) {
    parts.push(`${plural(c.holds, 'observation')} within the declared policy, boundary unchanged`);
  }
  if (c.not_an_access > 0) {
    parts.push(`${plural(c.not_an_access, 'metadata call')} that accessed no file`);
  }
  const evidence =
    report.evidence === 'sufficient'
      ? ''
      : ' Evidence is incomplete for at least one session, so the run supports no claim.';
  return `Effective access: ${parts.join('; ')}.${evidence}`;
}

/** One line for a live flag. Monitoring observes; it says when, never "before". */
export function liveFlagHeadline(flag: LiveFlag): string {
  const at = flag.flagged_wall_clock;
  const latency =
    flag.latency_ms === null ? '' : ` (${Math.round(flag.latency_ms)} ms after the evidence)`;
  switch (flag.kind) {
    case 'outside_policy':
      return `Flagged at ${at}${latency}: outside the declared policy. ${flag.statement}`;
    case 'boundary_changed':
      return `Flagged at ${at}${latency}: boundary changed. ${flag.statement}`;
    case 'unknown':
      return `Recorded at ${at}${latency}: not established from the evidence. ${flag.statement}`;
    case 'within_policy':
      return `Recorded at ${at}${latency}: within the declared policy. ${flag.statement}`;
    case 'not_an_access':
      return `Recorded at ${at}${latency}: no file accessed. ${flag.statement}`;
  }
}
