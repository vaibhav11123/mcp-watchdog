# Internals — evidence invariants

Canonical list: `EVIDENCE_INVARIANTS` in `packages/probe-core/src/diagnostics/evidence.ts`.

| ID | Enforced by |
|----|-------------|
| `no_execution_success_without_evidence` | observation adapter + deriveState |
| `no_stale_overwrite_newer_generation` | monitor generation gate |
| `unsupported_not_server_failure` | classify / soft-stop paths |
| `blocked_downstream_not_independent_failure` | diagnose missingEvidence |
| `no_host_claim_without_host_evidence` | CLI + observation hostConnection |
| `recovery_requires_matching_postcondition` | `verifyRecovery` |

Tests: `test/unit/evidence.invariants.test.ts`. Narrative: [`../EVIDENCE.md`](../EVIDENCE.md).
