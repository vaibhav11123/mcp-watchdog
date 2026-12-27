/**
 * Fleet Doctor reproducibility (FD-08, gate FD-G02): the same seed gives the
 * same schedule, injections and oracle verdict on every machine, and the wire
 * recorder does not change what the servers do.
 *
 * Lab-only. No `vscode`.
 */
export {
  REPRODUCTION_SCHEMA,
  compareFingerprints,
  MAX_DIFFERENCES_PER_PART,
  digestOf,
  formatDifferences,
  injectionFingerprint,
  runFingerprint,
  scheduleFingerprint,
  verdictFingerprint,
  type ConnectionEntry,
  type EpisodeEntry,
  type FingerprintDifference,
  type FingerprintPart,
  type InjectionRecord,
  type Phase,
  type RunFingerprint,
  type ScheduleFingerprint,
  type VerdictFingerprint,
} from './fingerprint';
export {
  REPRODUCTION_CAMPAIGN_SEED,
  REPRODUCTION_SET,
  manifestFor,
  runReproduction,
  type EpisodeRef,
  type ReproductionRun,
  type ReproductionRunOptions,
} from './run';
export {
  DEFAULT_GOLDEN,
  GOLDEN_SCHEMA,
  checkEpisode,
  checkGolden,
  readGolden,
  writeGolden,
  type CheckReport,
  type EpisodeCheck,
  type GoldenFile,
} from './main';
