/**
 * Fleet Doctor common diagnostic tool server (FD-07): nine read-only tools,
 * identical for every arm, that turn the controller's connection handles into
 * `fleet-evidence/v1` observations and accept `fleet-finding/v1` findings.
 *
 * Lab-only. No `vscode`.
 */
export {
  DiagnosticEngine,
  EVIDENCE_LAYER_ARMS,
  type DiagnosticBackend,
  type DiagnosticCallRecord,
  type DiagnosticEngineOptions,
  type ToolCallResult,
} from './engine';
export {
  evidenceLayerFromHook,
  runtimeEvents,
  type ChannelClass,
  type EvidenceFindingView,
  type EvidenceHistory,
  type EvidenceLayer,
  type EvidenceNotice,
  type EvidenceObservationView,
  type EvidenceRevalidation,
  type EvidenceRuntimeEvent,
  type ProcessRecord,
  type WireGeneration,
} from './evidenceSeam';
export {
  EPISODE_ROOT_TOKEN,
  handshakeFacts,
  observedRevisions,
  relativize,
  relativizeValue,
  resolveValue,
  type GenerationLog,
  type HandshakeFacts,
} from './observe';
export {
  DIAGNOSTIC_CONFIG_ENV,
  backendFromController,
  startDiagnosticService,
  type DiagnosticCallRequest,
  type DiagnosticCallResponse,
  type DiagnosticService,
} from './service';
export {
  BOUNDARY_PROBE_TOOLS,
  DIAGNOSTIC_SERVER_NAME,
  DIAGNOSTIC_SERVER_VERSION,
  DIAGNOSTIC_TOOLS,
  DIAGNOSTIC_TOOL_NAMES,
  DIMENSION_PRODUCER,
  type DiagnosticToolName,
  type ToolDefinition,
} from './tools';
