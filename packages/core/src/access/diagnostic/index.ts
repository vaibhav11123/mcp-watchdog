/**
 * Effective-access diagnostic (plan step `ea-d1-watchdog-diagnostic`): says,
 * from evidence alone, when an observation can no longer be trusted.
 * - offline diagnosis (`offline.ts`): recorded logs in, per observation the
 *   boundary revision, the policy label and whether the boundary changed since;
 * - live monitoring (`live.ts`, opt-in): the same answer as records stream in,
 *   flagged with a time and a latency.
 *
 * Built on the evidence model and the classifier. Everything exported here is
 * pure (no I/O, no `vscode`); `cli.ts` reads files and is run directly.
 */
export {
  DIAGNOSIS_SCHEMA,
  OBSERVATION_STATUSES,
  diagnoseRun,
  diagnoseSession,
  type BoundaryChange,
  type BoundarySince,
  type DiagnoseOptions,
  type DiagnosisAccess,
  type DiagnosisReport,
  type DiagnosisSessionInput,
  type ObservationDiagnosis,
  type ObservationStatus,
  type RecordTime,
  type SessionDiagnosis,
  type StatusCounts,
} from './offline';
export {
  LiveAccessMonitor,
  createMonitoredSink,
  type LiveDisagreement,
  type LiveFlag,
  type LiveFlagKind,
  type LiveMonitorOptions,
  type LiveMonitorResult,
  type LiveSessionConfig,
} from './live';
export {
  parseDiagnosticSessionConfig,
  validateDiagnosticSessionConfig,
  type DiagnosticSessionConfig,
} from './config';
export {
  DIAGNOSTIC_MODES,
  modeSupports,
  type DiagnosticMode,
  type DiagnosticModeId,
} from './modes';
