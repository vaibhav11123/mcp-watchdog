# Effective Access gates and quality-gate specs

The gate spec for Effective Access Diagnostics is [`gates.json`](gates.json). It is evaluated by the `swarm:gate` runner:

```bash
npm run ea:gate -- --id ea-x2-native-delegation
npm run ea:gate -- --all
```

Each run writes `gates/<id>.json` with the gate's exit code, its outcome, and the state of every output it consumed. The spec is `freshOnly`, so every command predicate runs fresh: no Effective Access decision is ever read from, or written to, the `swarm:gate` command cache.

## Outcome kinds

Every work order ends with one outcome, recorded in `gates/<id>.json`:

| Outcome | Meaning | Gate exit |
|---|---|---|
| `completed` | Valid run whose result is none of the kinds below, such as a confirmed prediction or a finished build step | 0 |
| `experiment_failed` | Valid measurement with an undesirable result, such as a leak | 0 |
| `hypothesis_refuted` | Valid measurement against the prespecified prediction | 0 |
| `inconclusive` | Valid run, but evidence is insufficient to decide; carries a reason and supports no claim | 0 |
| `unsupported` | Capability absent, with the qualification evidence | 0 |
| `harness_failed` | Our instrument or setup failed; not terminal | 1 until repaired; after 2 failed repairs the branch stops |

The five kinds are the ones frozen in [`protocol.json`](../protocol.json). A gate that names an `outcome` source reads the record its generator wrote: a kind string, or `{ "kind", "reason", "evidence", "repairs" }`. `inconclusive` needs a `reason`, `unsupported` needs `evidence`, and `harness_failed` needs `repairs`; a bare kind string takes them from the record around it. An absent or malformed record fails the gate. A gate without an outcome source ends `completed` when its predicates pass.

A multi-cell experiment (ea-x1, ea-x2, ea-x7) ends `completed` once its run is valid, and its findings are outputs with their own kinds. ea-x7 records `experiment_failed` for Gemini CLI, where a runtime event moved a live child's boundary with no sign of it in the parent's input, and `unsupported` with qualification evidence for Claude Code and Codex.

## Execution gates are dependency-aware

Each gate declares the specific outputs it `consumes`, such as `x0/claude/independent-child-mcp-config`. An output names its producer gate and, optionally, the record inside the producer's artifact that carries its outcome. Outputs from ea-x0 read the per-host qualification directly, with `qualified` mapped to `completed`.

| Input state | What the consuming gate does |
|---|---|
| `completed`, `experiment_failed`, `hypothesis_refuted` | Runs its own predicates |
| `unsupported` or `inconclusive` | Records that outcome, names the input in `stoppedBy`, and stops (exit 0, no claim) |
| missing, or `harness_failed` | Waits (exit 1) and names the input in `waitingOn`; its own predicates do not run |

- `anyOf` runs on any qualified alternative and records the stopped ones in `recordedStops`. ea-x2 uses it per host: it runs on Claude Code and Gemini CLI and records Codex's unsupported child MCP config.
- `allOf` stops on any stopped part.
- `onStop: "record"` documents a stopped arm without stopping the branch, for work orders that report a missing arm with its outcome kind. ea-x5 consumes ea-x7 drift on any host this way: it runs on the Gemini CLI finding and records Claude Code and Codex as `unsupported`.
- There is no blanket predecessor rule: the spec rejects `predecessors`, and an unrelated failing gate never blocks an independent branch.

On the parallel runner (`--jobs N`), commands of gates without inputs start up front. A gate that consumes outputs holds its commands until those inputs resolve to run, so a waiting or stopped gate never starts one. Branches resolve concurrently, each releasing its commands as soon as its own producers finish. `--id` also schedules the producers of the consumed outputs and the quality gates a publication gate reads. The schedule summary counts held commands. An output's `availableWhen` takes file predicates only.

## Publication gates fail closed

`ea-q1-quality-gates` and `ea-v2-publish` carry a `publicationGate` predicate over the publish set `claims.json`:

```json
{
  "claims": [
    {
      "id": "C1",
      "statement": "…",
      "track": "deterministic",
      "evidence": [{ "output": "x1/matrix", "layers": ["recorder", "stderr", "probe"] }]
    }
  ]
}
```

A claim enters the public set only if every evidence link resolves to a terminal outcome other than `inconclusive` (`completed`, `experiment_failed`, `hypothesis_refuted` or `unsupported`), every layer it lists appears in the output record's `evidenceLayers`, and all eight quality gates recompute to `completed`. A missing or empty publish set, a claim without evidence, an undeclared output, a missing artifact, a missing layer, or a quality gate that fails, waits or ends `inconclusive` fails the gate.

## The eight quality gates

None of these gates requires a particular result. Each is a gate in `gates.json` with its inputs declared in `consumes`, and its predicate is the command `npx tsx scripts/ea-quality-gate.ts --gate <name>`, which ea-q1 builds. The command computes the gate from files and prints a last line of JSON whose `passed` field must be `true`. Until it exists the gate fails closed.

### Scientific validity (`ea-q1-scientific-validity`)

- **Pass:** every prespecified condition in `protocol.json` was tested as specified, after `decidedAt`; every prediction of H0, H1 and H2 has a recorded result in whichever direction it fell; refuted predictions appear in the report.
- **Inputs:** signed `protocol.json`; the predictions and results of ea-x1r, ea-x1, ea-x2, ea-x7 and ea-x8.
- **Fails closed when:** an experiment artifact or its predictions file is missing; a unit started before `decidedAt`; a prediction has no recorded result; a `hypothesis_refuted` outcome is absent from the report.

### Evidence sufficiency (`ea-q1-evidence-sufficiency`)

- **Pass:** every statement in the publish set maps to `mcp-access-evidence/v1` receipts whose `evidence_quality` supports that statement, on the track the statement names.
- **Inputs:** `claims.json`; the receipts each claim references; the ea-k1 evidence-quality gate.
- **Fails closed when:** a claim has no receipts; a receipt field the statement depends on is `unknown`; a statement about LLM behaviour has no live-track (ea-x9) receipt.

### Experimental coverage (`ea-q1-experimental-coverage`)

- **Pass:** every required control in `protocol.controls` was executed or is documented with its outcome kind; transition coverage meets `coverageTargets` (the reference harness shows T1–T8; T1 or T2 for every host and tuple; T3 on one host that sends roots; T4 on one host or `unsupported` per host); `conformant` and `violation` each observed in the reference harness; coverage reported apart from n.
- **Inputs:** `protocol.json` controls and coverage targets; the ea-x1r contract table; the ea-x1, ea-x7 and ea-x8 coverage sections.
- **Fails closed when:** a required control has neither a run nor an outcome kind; a required transition is neither observed nor recorded with an outcome kind; coverage is folded into the unit count.

### Classifier validity (`ea-q1-classifier-validity`)

- **Pass:** independent classification of every decided observation follows the ground truth from the ea-x1r contract table and the declared controls, including the decoy marker; the ea-k1 mutation tests pass.
- **Inputs:** the ea-x1r contract table; ea-x1 and ea-x8 receipts; the ea-k1 mutation suite.
- **Fails closed when:** an observation disagrees with ground truth; a mutation (leak/denial flip, truncation, drift reorder) does not flip the outcome; ground truth is taken from a historical expectation.

### Reproduction (`ea-q1-reproduction`)

- **Pass:** ea-x3 and ea-r2 completed with terminal outcomes, and agreement or disagreement is reported per cell. Agreement is not required.
- **Inputs:** ea-x3 fresh-machine packets; the ea-r2 per-cell agreement report.
- **Fails closed when:** either reproduction is missing or `inconclusive`; a cell has no agreement or disagreement entry.

### Engineering utility (`ea-q1-engineering-utility`)

- **Pass:** for each diagnostic mode a claim names, ea-x5 meets `utilityCriteria`: zero missed violations, false-violation rate ≤ 2%, boundary-class accuracy ≥ 95%, revision attribution 100% when the roots exchange was recorded, unknown rate ≤ 10% with every layer and 100% with a layer removed, live p95 ≤ 1 s and max ≤ 5 s, offline p95 ≤ 2 s per run.
- **Inputs:** ea-x5 results per mode, host and tuple; `protocol.json` utility criteria; the modes `claims.json` names.
- **Fails closed when:** a claimed mode misses any criterion; a criterion was not measured for a claimed mode; a precedence claim rests on timestamps without enforcement or a host hook.

### Presentation (`ea-q1-presentation`)

- **Pass:** ea-p3 readers meet the prespecified comprehension criteria on all six tasks, including stating the limits, scored against the signed key.
- **Inputs:** ea-p3 reader answers; the signed answer key with its pass criteria, committed before the first reader as a salted digest (`p3/key-commitment.json`) and revealed after scoring (`p3/answer-key.json`, `p3/key-salt.txt`).
- **Fails closed when:** the key is unsigned; the revealed key and salt do not reproduce the committed digest, or a round started before the commitment (`scripts/ea-p3-key.ts verify`); a key citation no longer holds on the page (`scripts/ea-p3-key.ts check`); any task is below its criterion; a reader had project context.

### Adversarial review (`ea-q1-adversarial-review`)

- **Pass:** every material ea-r1 objection is resolved or reflected in a narrowed claim, each mapped to a claim id or a resolution record.
- **Inputs:** ea-r1 objections; the `claims.json` revision history.
- **Fails closed when:** a material objection has no resolution or narrowed claim; the review did not cover the topics in plan step 27.

## Adding a work order

When a work order lands, its generator writes an `outcome` record at the path its gate names (`<dir>/outcome.json` for work orders whose main artifact is not yet fixed), and per-output records with `outcome` and, where it applies, `evidenceLayers`. Adjust the gate's `consumes`, outputs and predicates in the same PR.
