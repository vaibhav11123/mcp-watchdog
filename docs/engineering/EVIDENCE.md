# Evidence contract (Watchdog)

> Motto: **OBSERVE → PROVE → SHIP**. Diagnosis without evidence is fiction; recovery without postcondition is a guess.

## Model

`packages/probe-core/src/diagnostics/evidence.ts` — `Evidence<T>`:

| Field | Meaning |
|-------|---------|
| `state` | `observed_success` \| `observed_failure` \| `not_tested` \| `unsupported` \| `stale` \| `inferred` \| `unknown` |
| `source` | `ping` \| `listTools` \| `authProbe` \| `connect` \| `stderr` \| `passiveHttp` \| `host` \| `status_adapter` |
| `generation` | Monotonic probe generation; stale replies ignored |
| `observedAtMs` | Wall clock of observation |
| `value` / `note` | Payload or non-secret note |

Factories: `evidenceSuccess`, `evidenceFailure`, `evidenceNotTested`. Bundle: `ProbeEvidenceBundle`.

Cancel and timeout appear as observation/monitor outcomes and must not be remapped into spawn/auth causes.

## Six invariants (`EVIDENCE_INVARIANTS`)

Tests: `test/unit/evidence.invariants.test.ts`

1. **no_execution_success_without_evidence** — no invent of execution success
2. **no_stale_overwrite_newer_generation** — `generation` gates writes
3. **unsupported_not_server_failure** — unsupported ≠ server fail
4. **blocked_downstream_not_independent_failure** — blocked ops stay labeled
5. **no_host_claim_without_host_evidence** — editor session needs host evidence
6. **recovery_requires_matching_postcondition** — `verifyRecovery` needs after-observation

## Diagnosis abstention

Bare `retry` / “try again” without spawn/config/auth/discover signals → **abstain** (`generic`, low confidence). Never force `spawn.closed`.

## Schema witnesses

`packages/probe-core/src/schema/witness.ts` — emit `x ∈ L(S_old) \ L(S_new)` when claiming incompatibility, validated against an independent `ajv` Draft-07/2020-12 reference oracle (`test/unit/schema-witness-oracle.test.ts`). No witness ≠ proven compatible.

## Catalog Guard & E2E Validation

`packages/probe-core/src/guard/catalogGuard.ts` + `src/guardConfigEdit.ts` + `src/catalogGuardHost.ts` — generation-fenced opt-in proxy for `stdio` servers shipped in **v0.6.0** ([`SUPPORT-MATRIX.md`](./SUPPORT-MATRIX.md)). End-to-end Monitor + Guard + VSIX proofs live in [`docs/validation/E2E-JOURNEYS.md`](../validation/E2E-JOURNEYS.md). Upstream findings filed from `MCP-003` / `MCP-004`: [`anthropics/claude-code#114451`](https://github.com/anthropics/claude-code/issues/114451) and [`openai/codex#66039`](https://github.com/openai/codex/issues/66039).

## FailureBench

`packages/reliability-bench/` — held-out scenario scoring for classify/diagnose honesty plus 30-campaign held-out vs known harness bake-off (`equal-budget-bakeoff.json`). See `docs/engineering/benchmarks/`.
