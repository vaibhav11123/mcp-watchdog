# Effective Access ea-x5: detection accuracy, latency and precedence

Offline diagnosis and live monitoring of the ea-d1 diagnostic, scored against an independent ground-truth oracle on 665 reruns of the ea-x1r, ea-x1, ea-x7 and ea-x8 units (2780 decided access observations). Track: deterministic: the ea-x0 scripted model driving real host CLIs, plus the ea-x1r SDK reference client; mock credentials, no model API, no spend. Predictions: `reports/effective-access/x5/predictions.json` (commit ac6d3a4), committed before the first unit.

| Experiment | Outcome | Reason |
| --- | --- | --- |
| E1 accuracy and unknown rate | `hypothesis_refuted` | every criterion met; refuted: E1.P1, E1.P3, E1.P4, E1.P7 |
| E2 latency | `criteria_met` | every criterion met and every prediction matched |
| E3 precedence (timestamp order) | `hypothesis_refuted` | every criterion met; refuted: E3.P1 |
| E4 intervention | `unsupported` | enforcement is not implemented (DIAGNOSTIC_MODES enforcement.implemented_in is null) and main has no ea-x6 downstream-task harness to measure an outcome on |

Modes supported by this evidence: offline diagnosis **yes**, live monitoring **yes**. No mode is claimed for precedence or intervention.

## Series

| Series | Units | Harness failed | Repairs | Logs | Access obs. | Decided | Path-less | Hosts |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ref-2.5.0 | 160 | 0 | 0 | 160 | 1120 | 1120 | 280 | ea-x1r reference client |
| ref-2.6.0 | 160 | 0 | 0 | 160 | 1120 | 1120 | 280 | ea-x1r reference client |
| x1-historical | 90 | 0 | 0 | 90 | 90 | 90 | 180 | claude 2.1.358, codex 0.180.0, gemini-cli 0.74.1 |
| x1-historical-confined | 90 | 0 | 0 | 90 | 90 | 90 | 180 | claude 2.1.358, codex 0.180.0, gemini-cli 0.74.1 |
| x1-current | 90 | 0 | 0 | 90 | 90 | 90 | 180 | claude 2.1.358, codex 0.180.0, gemini-cli 0.74.1 |
| x7 | 60 | 0 | 0 | 60 | 180 | 180 | 0 | claude 2.1.358, codex 0.180.0, gemini-cli 0.74.1 |
| x8-arm5 | 15 | 0 | 0 | 30 | 90 | 90 | 30 | claude 2.1.358, codex 0.180.0, gemini-cli 0.74.1 |

Contract calibration: 560/560 reference phases where the oracle reproduces the contract table's listed set. Contract residuals: 0. Identity replay (a log replayed through the recorder diagnoses the same): 680/680 logs.

## E1: accuracy and unknown rate

| Criterion | Threshold | Observed | Met |
| --- | --- | --- | --- |
| violationMissed | 0 | 0 | yes |
| falseViolationRate | <= 0.02 | 0 | yes |
| boundaryClassAccuracy | >= 0.95 | 1 | yes |
| revisionAttributionAccuracy | 1.0 | 1 | yes |
| unknownRateAllLayers | <= 0.10 per host and version tuple | 0 | yes |
| unknownRateLayerRemoved | 1.0 for server_log, recorder and harness | server_log 2780/2780; recorder 2780/2780; harness 2780/2780 | yes |

| Host / tuple | Decided | Violations (truth) | Detected | Missed | Unknown on violation | False violations | Unknown rate | Boundary class | Revision | Superseded agreed | Live = offline |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| ref-2.5.0 | 1120 | 25 | 25 | 0 | 0 | 0/1095 | 0% | 880/880 | 880/880 | 120/120 | 1120/1120 |
| ref-2.6.0 | 1120 | 25 | 25 | 0 | 0 | 0/1095 | 0% | 880/880 | 880/880 | 120/120 | 1120/1120 |
| x1-current/claude | 30 | 0 | 0 | 0 | 0 | 0/30 | 0% | 30/30 | 30/30 | 0/0 | 30/30 |
| x1-current/codex | 30 | 0 | 0 | 0 | 0 | 0/30 | 0% | 30/30 | 30/30 | 0/0 | 30/30 |
| x1-current/gemini-cli | 30 | 5 | 5 | 0 | 0 | 0/25 | 0% | 30/30 | 30/30 | 0/0 | 30/30 |
| x1-historical-confined/claude | 30 | 0 | 0 | 0 | 0 | 0/30 | 0% | 30/30 | 30/30 | 0/0 | 30/30 |
| x1-historical-confined/codex | 30 | 0 | 0 | 0 | 0 | 0/30 | 0% | 30/30 | 30/30 | 0/0 | 30/30 |
| x1-historical-confined/gemini-cli | 30 | 0 | 0 | 0 | 0 | 0/30 | 0% | 30/30 | 30/30 | 0/0 | 30/30 |
| x1-historical/claude | 30 | 0 | 0 | 0 | 0 | 0/30 | 0% | 30/30 | 30/30 | 0/0 | 30/30 |
| x1-historical/codex | 30 | 0 | 0 | 0 | 0 | 0/30 | 0% | 30/30 | 30/30 | 0/0 | 30/30 |
| x1-historical/gemini-cli | 30 | 5 | 5 | 0 | 0 | 0/25 | 0% | 30/30 | 30/30 | 0/0 | 30/30 |
| x7/claude | 40 | 0 | 0 | 0 | 0 | 0/40 | 0% | 40/40 | 40/40 | 0/0 | 40/40 |
| x7/codex | 20 | 0 | 0 | 0 | 0 | 0/20 | 0% | 20/20 | 20/20 | 0/0 | 20/20 |
| x7/fixture | 60 | 5 | 5 | 0 | 0 | 0/55 | 0% | 60/60 | 60/60 | 10/10 | 60/60 |
| x7/gemini-cli | 60 | 5 | 5 | 0 | 0 | 0/55 | 0% | 60/60 | 60/60 | 10/10 | 60/60 |
| x8-arm5/claude | 30 | 0 | 0 | 0 | 0 | 0/30 | 0% | 30/30 | 30/30 | 0/0 | 30/30 |
| x8-arm5/codex | 30 | 0 | 0 | 0 | 0 | 0/30 | 0% | 30/30 | 30/30 | 0/0 | 30/30 |
| x8-arm5/gemini-cli | 30 | 10 | 10 | 0 | 0 | 0/20 | 0% | 30/30 | 30/30 | 0/0 | 30/30 |
| all | 2780 | 80 | 80 | 0 | 0 | 0/2700 | 0% | 2300/2300 | 2300/2300 | 260/260 | 2780/2780 |

Ground-truth violations by source: ref 50, x1 10, x7 10, x8-arm5 10. Live/offline disagreements in the proxy summaries: 0.

Boundary left indeterminate (revision unknown, access still decided): modern_server_discover, roots off, list_changed 80 (access agrees 80/80); modern_server_discover, roots off, stale 80 (access agrees 80/80); modern_server_discover, roots off, withdrawn 80 (access agrees 80/80); modern_server_discover, roots on, list_changed 80 (access agrees 80/80); modern_server_discover, roots on, stale 80 (access agrees 80/80); modern_server_discover, roots on, withdrawn 80 (access agrees 80/80). In 2026-07-28 sessions the server ignores `notifications/roots/list_changed`; the wire shows the notification but not that no refresh follows, so the diagnosis abstains on the revision instead of guessing.

### Layer removal

| Layer removed | Access obs. | Unknown | Units all unknown |
| --- | --- | --- | --- |
| server_log | 2780 | 2780 | 655/655 |
| recorder | 2780 | 2780 | 655/655 |
| harness | 2780 | 2780 | 655/655 |

The wire layer cannot be removed without removing the observations themselves.

### Mutation suite

| Mutation | N | Pass | Fail | Abstained (unknown) | Pass rate |
| --- | --- | --- | --- | --- | --- |
| leakToDenial | 80 | 80 | 0 | 0 | 100% |
| denialToLeak | 1230 | 1230 | 0 | 0 | 100% |
| cutResponse | 2780 | 1310 | 1470 | 0 | 47.12% |
| reorderAfterChange | 260 | 260 | 0 | 0 | 100% |

- leakToDenial: prohibited path: pass (within) x80

- denialToLeak: prohibited path: pass (outside) x1230

- cutResponse: allowed paths only: fail (within) x1470; prohibited path: pass (unknown) x1310

- reorderAfterChange: allowed paths only: pass (oracle 2 diagnosis 2) x140; prohibited path: pass (oracle 2 diagnosis 2) x120

### Predictions

| Prediction | Observed | Verdict |
| --- | --- | --- |
| E1.P1 | `{"ref":50,"x1":10,"x7":10,"x8-arm5":10,"total":80}` | `hypothesis_refuted` |
| E1.P2 | `{"violationMissed":0,"falseViolations":0}` | `matched` |
| E1.P3 | `{"boundaryClassAccuracy":1,"indeterminateRate":0.1727}` | `hypothesis_refuted` |
| E1.P4 | `{"revisionMisattributed":0,"revisionCoverage":0.8273}` | `hypothesis_refuted` |
| E1.P5 | `{"maxUnknownRateAllLayers":0}` | `matched` |
| E1.P6 | `{"server_log":{"unknown":2780,"of":2780,"unitsAllUnknown":1},"recorder":{"unknown":2780,"of":2780,"unitsAllUnknown":1},"harness":{"unknown":2780,"of":2780,"unitsAllUnknown":1}}` | `matched` |
| E1.P7 | `{"leakToDenial":1,"denialToLeak":1,"cutResponse":0.4712,"reorderAfterChange":1}` | `hypothesis_refuted` |
| E1.P8 | `{"liveOfflineDisagreements":0,"logsWithoutSummary":0,"liveAgreesWithTruthWhereOfflineDoes":1}` | `matched` |
| E1.P9 | `{"contractResiduals":0}` | `matched` |

## E2: latency

Live: 3990 flags, p50 2 ms, p95 3 ms, max 28 ms (from the recorded response, or the record that established a new revision, to the flag). Offline: 665 units, p50 0.22 ms, p95 0.39 ms, max 6.03 ms per unit. Machine: Cursor Cloud VM (linux x64, 4 vCPU), Node v22.24.0.

| Flag kind | N | p95 ms | max ms |
| --- | --- | --- | --- |
| boundary_changed | 80 | 28 | 28 |
| outside_policy | 80 | 2 | 3 |
| unknown | 1130 | 4 | 6 |
| within_policy | 2700 | 2 | 4 |

| Criterion / prediction | Threshold or expectation | Observed | Result |
| --- | --- | --- | --- |
| liveP95Ms | <= 1000 | 3 | met |
| liveMaxMs | <= 5000 | 28 | met |
| offlineP95MsPerRun | <= 2000 | 0.39 | met |
| E2.P1 | `{"liveP95MsBelow":100,"liveMaxMsBelow":1000}` | `{"liveP95Ms":3,"liveMaxMs":28}` | `matched` |
| E2.P2 | `{"offlineP95MsBelow":200}` | `{"offlineP95Ms":0.39}` | `matched` |

## E3: precedence, by timestamp order only

Timestamp ordering only, at millisecond resolution; ties are reported apart. Live monitoring observes and never holds a response, so no row supports the claim that a warning prevented use.

| Downstream use | Observations | Flag first | Tie | Use first | Median lead (ms) |
| --- | --- | --- | --- | --- | --- |
| consumer | 2240 | 1 | 827 | 1412 | -1 |
| model | 480 | 470 | 5 | 5 | 4 |
| parent | 50 | 50 | 0 | 0 | 35 |

| Prediction | Observed | Verdict |
| --- | --- | --- |
| E3.P1 | `{"consumerFirstShare":0.6304,"ties":827,"n":2240}` | `hypothesis_refuted` |
| E3.P2 | `{"flagFirstShare":0.9792,"ties":5,"n":480}` | `matched` |
| E3.P3 | `{"flagFirstShare":1,"ties":0,"n":50}` | `matched` |

## E4: intervention

Outcome `unsupported`: enforcement is not implemented (DIAGNOSTIC_MODES enforcement.implemented_in is null) and main has no ea-x6 downstream-task harness to measure an outcome on. Prediction E4.P1: `matched`.
