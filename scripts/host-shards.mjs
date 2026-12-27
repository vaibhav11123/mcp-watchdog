/**
 * Host test files (basenames under test/host, without `.test.ts`) per parallel
 * VS Code instance, balanced by measured per-file time: about 18 s each on a
 * 4 vCPU VM, of which liveEh alone is 17 s. Every host test file must appear
 * in exactly one shard (scripts/test-host.mjs checks).
 */
export const HOST_SHARDS = {
  a: ['liveEh', 'trust', 'investigation', 'onboarding'],
  b: ['triage', 'alerts', 'catalogGuard', 'extension'],
};
