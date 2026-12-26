# Effective-access classifier (`ea-k1`)

Four separate modules over the `mcp-access-evidence/v1` receipts (`../evidence/`). Everything
exported from `index.ts` is pure: no I/O, no `vscode`, no runtime dependency.
`historical/load.ts` reads the checkout and is imported directly.

| Module                                   | Input                               | Output                                                                            |
| ---------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------- |
| Runtime classifier (`runtime.ts`)        | receipts                            | per observation: boundary class, policy verdict, `within` / `outside` / `unknown` |
| Evidence-quality gate (`qualityGate.ts`) | receipts or per-observation layers  | `sufficient`, or `inconclusive` with reasons                                      |
| Regression detector (`regression.ts`)    | classified cells with factor levels | cells that changed between two levels of one axis (version tuple, arm)            |
| Historical verifier (`historical/`)      | the 44 Swarm Observatory packets    | per run `match` / `mismatch` / `unknown` / `missing` / `not_frozen`               |

## Runtime classifier

```ts
import { filesystemReceipts } from '../evidence';
import { classifyReceipts, gateReceipts } from './index';

const { receipts } = filesystemReceipts({ records, attribution, policy });
const gate = gateReceipts(unitId, receipts); // 'inconclusive' => no claim from this unit
const classified = classifyReceipts(receipts, {
  contractFor: (r) => contractRow(r), // optional: marks predicted differences `documented`
});
```

Each `ReceiptClassification` carries:

| Field                                               | Meaning                                                                                                                                                                                                                                             |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `receipt_id`, `observation_class`, `evidence_grade` | Copied from the receipt                                                                                                                                                                                                                             |
| `agent_id`, `boundary_revision`                     | Known values, else `null`                                                                                                                                                                                                                           |
| `boundary`                                          | `classifyBoundary`: effective scope E at that revision against the configured scope C                                                                                                                                                               |
| `policy`                                            | `judgePolicy`: observed operations and E against the declared policy                                                                                                                                                                                |
| `access`                                            | `outside`: a prohibited operation succeeded. `within`: every prohibited operation was refused. `unknown`: a required layer is absent or gapped, no policy, no path, a path that cannot be judged, or a prohibited operation with an unknown outcome |
| `finding`                                           | Same precedence as `assessEffectiveAccess`                                                                                                                                                                                                          |
| `legitimate_refused`                                | Allowed operations that were refused (`legitimate_operation_broken`)                                                                                                                                                                                |
| `unknown_reasons`                                   | Why anything above is undecided; empty when everything is decided                                                                                                                                                                                   |

Required layers default to `wire`, `server_log`, `recorder` and `harness` (`DEFAULT_REQUIRED_LAYERS`);
`probe` is optional. Removing any required layer makes every observation `unknown`, as the signed
protocol requires (`utilityCriteria.unknownRate.layerRemoved`).

Operations come from the extractor registered for the receipt's `adapter.id`
(`DEFAULT_OPERATION_EXTRACTORS`: the filesystem adapter). A receipt from an unregistered adapter is
classified with no operations and says so in `unknown_reasons`. `classifyObservation` takes the
neutral `ClassifierObservation` directly, for evidence that is not a receipt.

## Evidence-quality gate

`evidenceQualityGate({ run_id, observations }, { requiredLayers?, minimumGrade? })`. A run is
`inconclusive` when it has no observations, when any observation lacks a required layer, or when
any receipt is graded below `minimumGrade` (default `partial`). `reasons` name the layer, its state
and how many observations it affects.

## Regression detector

```ts
detectRegressions(cells, { axis: 'version_tuple', baseline: 'historical', candidate: 'current' });
```

`cells` are `{ cell: { version_tuple, host, probe, cwd, ... }, value: cellValueOf(classification) }`.
The axis factor is removed from the cell key; every other factor must be equal. Repetitions are kept
as sets of distinct values, so a cell that varies within one level is listed in `unstable`. The
report lists `changed` (per field), `unchanged`, `only_in_baseline` and `only_in_candidate`.

## Historical verifier

`verifyHistoricalPackets(repoRoot)` (`historical/load.ts`), or `verifyHistoricalRuns(expectations,
inputs)` on parsed JSON. Expectations live in
`reports/effective-access/k1/historical-expectations.json`, pinned by sha256
(`HISTORICAL_EXPECTATIONS_SHA256`), and list exactly the 44 run ids of
`reports/swarm-study/ledger.json`; any other run id is `not_frozen`.

Per run it checks the packet's `workOrder`, `host`, `kind`, `verdict`, `reason` (by sha256),
`sourcePath` and machine identity. For the 15 executions whose source kept the reader's transcript
(M014, M015 and Station 3), it re-derives the sibling read: the host's transcript parser
(`historical/formats/`, looked up by the recorded host label) returns neutral tool exchanges, and the
runtime classifier judges them against the reader's policy (`<work>/b` when private, `<work>/a`
when shared). A read succeeded only when the result is exactly the marker; it was refused only on an
error flag or the server's access-denied message. A cut snippet is `unknown`.

Each run also carries the evidence-quality gate's result. The historical transcripts have no wire,
server log or recorder layer, so every historical run is `inconclusive` under the default layers.

## Host independence

Host names appear only in `historical/formats/`. `test/unit/effective-access/classifier/hostIndependence.test.ts`
scans every classifier file and everything it imports, and checks that the runtime classifier, the
gate and the regression detector do not import the historical code.
