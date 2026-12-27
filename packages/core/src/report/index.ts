/**
 * Portable evidence report (`watchdog-report/v1`): schema, builder,
 * renderer, and the adapter from an effective-access diagnosis. Importable
 * without the vscode module.
 */

export * from './schema';
export {
  ReportRedactionError,
  SCANNER,
  buildReport,
  isMetadataEvent,
  sri,
  summarize,
  type BuiltReport,
  type ReportBuildOptions,
  type ReportLeak,
} from './build';
export { REPORT_CSP, renderReportHtml, type RenderModel } from './render';
export {
  recordedThroughCatalogGuard,
  reportFromDiagnosis,
  type FromDiagnosisOptions,
  type RecordedSession,
} from './fromDiagnosis';
export { checkReport, writeReport, type ReportCheck } from './write';
