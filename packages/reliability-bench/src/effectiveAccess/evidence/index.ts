/**
 * MCP access evidence model `mcp-access-evidence/v1` (plan step
 * `ea-d2-boundary-receipts`): one receipt per observation, a server-neutral
 * core schema, the six questions every receipt answers, and the filesystem
 * adapter that builds receipts from a wire-tap log.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */
export {
  ACCESS_EVIDENCE_SCHEMA,
  ATTRIBUTION_FIELDS,
  EVIDENCE_FIELDS,
  EVIDENCE_LAYERS,
  RECEIPT_KEYS,
  UNKNOWN_REASONS,
  assessEvidenceQuality,
  isKnown,
  known,
  unknown,
  validateAccessEvidenceReceipt,
  valueOf,
  type AccessEvidenceReceipt,
  type AdapterSection,
  type BoundaryRevision,
  type ConfiguredPolicy,
  type ContentDigest,
  type DeclaredScopePolicy,
  type EvidenceField,
  type EvidenceFieldName,
  type EvidenceGrade,
  type EvidenceLayer,
  type EvidenceQuality,
  type EvidenceSource,
  type Known,
  type LayerState,
  type NegotiatedCapabilities,
  type Observation,
  type ObservationClass,
  type ObservationOutcome,
  type ObservationTime,
  type PeerInfo,
  type ToolResponseDigest,
  type Unknown,
  type UnknownReason,
} from './schema';
export {
  answerAllReceiptQuestions,
  answerReceiptQuestions,
  type Answer,
  type EffectivePolicyAnswer,
  type PolicyChange,
  type ReceiptAnswers,
  type Tri,
} from './questions';
export { canonicalJson, contentDigests, sha256Hex } from './digest';
export {
  FILESYSTEM_ADAPTER_ID,
  FILESYSTEM_ADAPTER_VERSION,
  FILESYSTEM_METADATA_TOOLS,
  filesystemAccessOperations,
  filesystemReceipts,
  isFilesystemMetadataCall,
  type AgentAttribution,
  type FilesystemAccessPath,
  type FilesystemAdapterDetail,
  type FilesystemPolicyInput,
  type FilesystemReceiptInput,
  type FilesystemReceiptResult,
  type ToolCallRef,
} from './filesystemAdapter';
