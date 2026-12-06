# Source map

| Concern | Primary files |
|---------|----------------|
| Activate / commands | `src/extension.ts` |
| Probe loop / cancel / generation | `src/monitor.ts` |
| Trust gate | `src/trust.ts` |
| Status → observation | `src/observationFromStatus.ts` |
| Evidence model | `packages/probe-core/src/diagnostics/evidence.ts` |
| Classify / abstain | `packages/probe-core/src/diagnostics/classify.ts` |
| Diagnose / verifyRecovery | `packages/probe-core/src/diagnostics/diagnose.ts` |
| Healthy AND | `packages/probe-core/src/diagnostics/deriveState.ts` |
| Schema witnesses | `packages/probe-core/src/schema/witness.ts` |
| FailureBench | `packages/reliability-bench/src/*` |
| CLI probe / fix | `src/cli/probeOnce.ts`, `src/cli/fixApply.ts` |
| Walkthrough runner | `scripts/run-walkthrough.mjs`, `scripts/verify-walkthrough.mjs` |
