# Swarm Observatory test matrix

Status: frozen at T000. Implementation is incomplete until every row exists and `npm run test:unit` exits 0. T000 writes no measurement packet and does not claim that a third-party runtime cannot fail.

Every INV-S id is named here: INV-S1, INV-S2, INV-S3, INV-S4, INV-S5, INV-S6, INV-S7, INV-S8, INV-S9, INV-S10, INV-S11, INV-S12, INV-S13, INV-S14, INV-S15, INV-S16.

## Proof and induction tests

| File | Obligation |
|------|------------|
| `test/unit/swarm/invariants.induction.test.ts` | For each INV-S id, the initial state holds, and every legal step in the frozen small model preserves the invariant. |
| `test/unit/swarm/boundedExhaustive.test.ts` | Enumerate the frozen bounds: workers 1..3, schedules of length `<= 6`, two processes, PID reuse, and one injected fault. A violation writes a counterexample and fails. |

## Contract oracle tests

| File | Obligation |
|------|------------|
| `test/unit/swarm/contracts.baseline.test.ts` | Each of the six contracts has a documented-correct baseline that scores `PASS`. |
| `test/unit/swarm/contracts.defect.test.ts` | Each contract has a seeded defect that scores `FAIL` and names the invariant. |
| `test/unit/swarm/contracts.sharing.test.ts` | Explicit shared `MEMORY_FILE_PATH`, shared Playwright context, and shared sequential-thinking HTTP history score as sharing, not as a leak. |

## Mutation tests

| File | Obligation |
|------|------------|
| `test/unit/swarm/oracleMutations.test.ts` | Named mutants that drop seed inequality, drop machine-id check, treat simulation as runtime, accept a hand-typed metric, ignore PID start identity, hide a negative result, or treat `no_secret` as success when the key is present. Every non-equivalent mutant is killed. A surviving mutant fails the gate. |

## Property tests

Seeded. No new package.

| File | Obligation |
|------|------------|
| `test/unit/swarm/packet.properties.test.ts` | Generated packets keep schema closure; mixed-machine series never verify; confirmation seed never equals discovery seed; secret values never appear in serialized packets. |

Counterexamples are shrunk to a minimal packet and saved under `reports/swarm-study/factory/counterexamples/`.

## History and Magma-style tests

| File | Obligation |
|------|------------|
| `test/unit/swarm/history.checker.test.ts` | A recorded operation history is checked against the contract model. An injected stale catalog, leaked process, or sibling blast is detected only after reach and trigger are both true. |

Existing catalog-race gates stay unchanged.

## Gate tests

| File | Obligation |
|------|------------|
| `test/unit/swarm-gate.test.ts` | Missing artifact exits 1; unusable spec exits 2; skip statuses fail; predecessor failure blocks the next work order; `--all` fails if any required gate is missing. |

## Invariant to test file

| Invariant | Files that fail if it is broken |
|-----------|----------------------------------|
| INV-S1 | `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm-gate.test.ts` |
| INV-S2 | `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm-gate.test.ts` |
| INV-S3 | `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm-gate.test.ts` |
| INV-S4 | `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/packet.properties.test.ts` |
| INV-S5 | `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/oracleMutations.test.ts` |
| INV-S6 | `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/packet.properties.test.ts` |
| INV-S7 | `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/packet.properties.test.ts` |
| INV-S8 | `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/oracleMutations.test.ts` |
| INV-S9 | `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/packet.properties.test.ts` |
| INV-S10 | `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/boundedExhaustive.test.ts`, `test/unit/swarm/oracleMutations.test.ts` |
| INV-S11 | `test/unit/swarm/contracts.sharing.test.ts`, `test/unit/swarm/invariants.induction.test.ts` |
| INV-S12 | `test/unit/swarm/invariants.induction.test.ts` |
| INV-S13 | `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/oracleMutations.test.ts` |
| INV-S14 | `test/unit/swarm/invariants.induction.test.ts`, `test/unit/swarm/oracleMutations.test.ts` |
| INV-S15 | `test/unit/swarm/invariants.induction.test.ts` |
| INV-S16 | `test/unit/swarm/contracts.baseline.test.ts`, `test/unit/swarm/contracts.defect.test.ts` |

## Negative impossibility tests

The checker must reject the forbidden claim:

- mixed-machine curve cannot become supported
- forty-request pilot cannot become a general effectiveness claim
- laptop inventory cannot appear in a Cloud packet
- `/Users/` path cannot pass M000
- agent prose cannot mark a gate passed

## Runtime tests

Runtime tests remain explicit Cloud VM commands, not unit tests: capture-server launches, native qualification, Playwright, Ollama, and live-route probes. Those runs can find bugs. They do not prove a host cannot fail.

## Proof-layer verify

`npm run test:unit` exits 0, mutation score for the named swarm mutants is 100 percent of non-equivalent mutants, and the bounded exhaustive run writes `reports/swarm-study/factory/bounded-exhaustive.json` with `violations: 0` or a counterexample that stops the factory.
