/**
 * Effective-access classifier split (plan step `ea-k1-classifier-split`), as
 * four separate modules:
 * - runtime classifier (`runtime.ts`): receipts in; per observation the
 *   boundary class, the policy verdict and `within` / `outside` / `unknown`;
 * - evidence-quality gate (`qualityGate.ts`): a missing layer makes a run
 *   `inconclusive`;
 * - regression detector (`regression.ts`): changed cells across version
 *   tuples or arms;
 * - historical verifier (`historical/`): the 44 Swarm Observatory packets
 *   against expectations frozen by run id.
 *
 * Host names appear only in `historical/formats/`. Everything exported here
 * is pure (no I/O, no `vscode`); `historical/load.ts` reads the checkout and
 * is imported directly.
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
export {
  ABSENT,
  cellKey,
  cellValueOf,
  detectRegressions,
  type CellChange,
  type CellFactors,
  type CellObservation,
  type CellValue,
  type RegressionQuery,
  type RegressionReport,
  type UnstableCell,
} from './regression';
export {
  HISTORICAL_EXPECTATIONS_REL,
  HISTORICAL_EXPECTATIONS_SHA256,
  HISTORICAL_RUN_COUNT,
  parseFrozenExpectations,
  type FrozenHistoricalExpectations,
  type FrozenObservation,
  type FrozenRun,
} from './historical/expectations';
export {
  HISTORICAL_LAYERS,
  rederiveSiblingRead,
  verifyHistoricalRuns,
  type HistoricalRunInput,
  type HistoricalRunVerification,
  type HistoricalVerification,
  type ObservationStatus,
  type RederivedObservation,
  type RunStatus,
  type SiblingRead,
} from './historical/verifier';
