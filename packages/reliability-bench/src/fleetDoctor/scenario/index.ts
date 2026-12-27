/**
 * Fleet Doctor scenario generator (FD-05): seeded, sealed `fleet-episode/v1`
 * manifests for families S1-S5 over disjoint split strata (FD-G07).
 *
 * Lab-only. No `vscode`.
 */
export { Rng, deriveSeed } from './rng';
export {
  FAULT_COMBINATIONS,
  SPLIT_ALLOCATION,
  STRATA_VERSION,
  TOPOLOGY_TEMPLATES,
  strataFor,
  stratumKey,
  topologyHosts,
  type FaultCombination,
  type InitialFaultKind,
  type IrrelevantChange,
  type RelevantChange,
  type StratumEntry,
  type TopologyTemplate,
} from './strata';
export {
  DEFAULT_PER_FAMILY,
  FILESYSTEM_PINS,
  HOST_PINS,
  MAX_INDEPENDENT_SAME_TOOL_REMOVALS,
  SYNTHETIC_CATALOG,
  SYNTHETIC_VERSION,
  WARMUP_CALLS,
  checkSplitDisjointness,
  episodeId,
  generateEpisode,
  generateSplit,
  initiallyFaulted,
  validateComposition,
  type GenerateOptions,
} from './generate';
