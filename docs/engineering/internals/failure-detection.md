# Internals — failure detection

**Source:** `packages/probe-core/src/diagnostics/{classify,diagnose,deriveState,evidence}.ts` · `src/monitor.ts` · `src/observationFromStatus.ts`

## Pipeline

1. **Monitor** runs connect → ping → listTools (and optional auth/execution) under a `probeGeneration`.
2. Each step records `Evidence` (`observed_success` / `observed_failure` / `not_tested`, …).
3. **deriveServerState** requires discovery **and** execution evidence for `healthy`.
4. **observationFromStatus** maps status → Doctor dims **without inventing** success.
5. **classifyCause** / **diagnose** may **abstain** when signals are only “retry”.

## Cancel / timeout

User cancel → cancelled observation, not remapped to `spawn.closed`. Timeouts stay timeouts until a later generation proves otherwise.

## Dual-truth

Host editor session health is a separate dimension (`hostConnection`). CLI journeys leave it `unknown` unless host evidence exists.
