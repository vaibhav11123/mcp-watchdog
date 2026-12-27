/**
 * Effective-access runtime classifier and evidence-quality gate:
 * - runtime classifier (`runtime.ts`): receipts in; per observation the
 *   boundary class, the policy verdict and `within` / `outside` / `unknown`;
 * - evidence-quality gate (`qualityGate.ts`): a missing layer makes a run
 *   `inconclusive`.
 *
 * The regression detector and the historical verifier are lab tools and stay
 * in reliability-bench. Everything exported here is pure (no I/O, no `vscode`).
 */
export {
  ACCESS_LABELS,
  DEFAULT_REQUIRED_LAYERS,
  type AccessLabel,
  type ClassifierObservation,
  type ObservationClassification,
} from './observation';
export {
  DEFAULT_OPERATION_EXTRACTORS,
  classifyObservation,
  classifyReceipt,
  classifyReceipts,
  observationFromReceipt,
  type ClassifyOptions,
  type ClassifyReceiptOptions,
  type OperationExtractor,
  type ReceiptClassification,
} from './runtime';
export {
  evidenceQualityGate,
  gateReceipts,
  receiptEvidence,
  type EvidenceGateOptions,
  type EvidenceGateOutcome,
  type EvidenceGateResult,
  type ObservationEvidence,
  type RunEvidence,
} from './qualityGate';
