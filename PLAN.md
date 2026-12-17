# PLAN — detection harness: a labelled corpus, run by one command

Status: in progress on `feat/detection-harness`. Nothing here is released, published or announced.
Package: [`packages/detection-harness`](./packages/detection-harness). Plan written before the code.

## Why

The reliability bench is real engineering, but only its authors can run it: it wants pinned Codex and
Claude Code binaries, a private ops submodule, and knowledge of the flag soup in
`scripts/reliability-bench.ts`. A stranger cannot get a number out of it, and a number nobody else can
reproduce is not evidence.

This change adds one thing beside the bench: a harness that takes a **labelled corpus** of MCP
servers, runs **the extension's own probes** against it, and prints a **detection rate** and a
**false-positive rate** with the counts behind them. The two upstream reproductions already in the
repo (`reproductions/MCP-002`, `reproductions/MCP-004`) are the seed entries.

## What the number means

- A **corpus entry** is one MCP server (stdio or streamable HTTP) plus the client behaviour it is
  exercised with, labelled `healthy` or `faulty:<class>`.
- A **probe** is one of the watchdog's own checks: the availability probe (`probeServerOnce`, the same
  path the CLI's `doctor` uses) or the catalog-consistency probe (served catalog vs the server's own
  truth).
- An entry is **flagged** when any probe in the pack flags it. `healthy` entries must not be flagged.
- **Detection rate** = flagged faulty / faulty total. **False-positive rate** = flagged healthy /
  healthy total. Counts are printed next to every rate.
- **Class accuracy** is reported (does `causeId` match the labelled class?) but is not the gate.

## Non-goals

- Not a claim about Codex or Claude Code binaries. The seed entries replay the *scenario* (stale
  overwrite, aborted in-flight refresh) against the same barrier fixture that produced the upstream
  evidence; they do not run those CLIs.
- No release, no store publish, no announcement.
- No change to extension behaviour: nothing under `src/` changes, so no user-visible surface moves.

## Milestones

**M0 — Baseline.** `npm ci`, then `compile`, `lint`, `format:check`, `vitest run` on a clean clone.
Acceptance: the output is recorded, including any pre-existing failure and its cause.
*Recorded 2026-12-17:* compile, lint and format:check green; `vitest run` 413/414.
`test/unit/cli-probeOnce.test.ts` › "classifies ENOENT without clobbering to generic" fails on this
Linux sandbox because spawning a missing binary returns `EACCES` here, not `ENOENT`, so the
classifier correctly answers `generic`. Pre-existing, environment-specific, and left alone.

**M1 — Corpus contract.** `corpus/manifest.json` plus a loader that validates it.
Acceptance: duplicate ids, unknown labels, unknown probe kinds and missing required fields are each
rejected with a message naming the entry; the shipped manifest validates; tests cover every rejection.

**M2 — Fixtures.** Healthy and faulty servers under `corpus/servers/`.
Acceptance: every fixture runs under `node` with no extra install, and every faulty fixture fails in
exactly the way its label claims when probed by hand.

**M3 — Availability probe.** Wraps the shipped `probeServerOnce`.
Acceptance: a healthy echo fixture is not flagged and a spawn failure is flagged, offline, in tests.

**M4 — Catalog-consistency probe.** Replays MCP-002 (stale overwrite) and MCP-004 (aborted in-flight
refresh) against the existing barrier aggregator, with the server's own `catalog.json` as the
independent oracle.
Acceptance: the probe reports divergence for both seed entries and no divergence for a stable
catalog, each in a test.

**M5 — Scoring and CLI.** `npm run harness` prints the counts and both rates; `--json` emits the same
machine-readably.
Acceptance: scoring is unit-tested against hand-checked counts; the command exits non-zero when there
is a false positive or a missed faulty entry; the measured output is pasted into the README verbatim.

**M6 — Docs and demo.** A README section with the single command and the expected output, a screen
recording of at most two minutes at `docs/media/harness-demo.mp4`, and a CHANGELOG `[Unreleased]` line.
Acceptance: the video shows the command and the number appearing; the README command works on a clean
clone.

## Risks

- A small corpus makes rates coarse: one entry is 12.5 points at eight faulty entries. Counts are
  always printed next to the rates, and the README says so.
- Fixture timing on a loaded CI box: every hold has an explicit timeout, and a timed-out hold is
  reported as a timeout rather than counted as a detection.
- Windows CI: no shell constructs in the harness, all paths through `node:path`, every fixture spawned
  with `process.execPath`.

## Verification (2026-12-17, Ubuntu 24.04, Node 22.24.0, clean `npm ci`)

| Gate | Result |
| --- | --- |
| `npm run compile` | green (the new package is in `tsconfig.json`) |
| `npm run lint` | green |
| `npm run format:check` | green (harness src and corpus json added to the glob) |
| `npm run test:unit` | 447/448 — only the M0 ENOENT/EACCES failure above |
| `npm run build` | green (`dist/extension.js`, `dist/cli.js`) |
| `npm run smoke` | green (`SMOKE OK: connect + ping succeeded`) |
| `node scripts/test-integration.mjs` | green (`INTEGRATION OK`) |
| `npm run harness` | first corpus: detection 8/8, false positives 0/7, class accuracy 5/8, 20 s |

## A-bar re-measurement (31 entries, after the diagnosis fix)

| Metric | Before | After |
| --- | --- | --- |
| corpus | 15 entries (7 healthy, 8 faulty) | 31 entries (12 healthy, 19 faulty) |
| detection rate | 8/8 | 19/19 (100.0%) |
| false-positive rate | 0/7 | 0/12 (0.0%) |
| class accuracy | 5/8 (62.5%) | 18/19 (94.7%) |

The one remaining class miss is `faulty-garbage-stdout`: the server writes human text to stdout, the
client only ever sees silence, and the probe names `transport.timeout`. It is left labelled
`protocol.incompatible` and left in the corpus rather than relabelled to fit.

## Definition of done

Whole suite green (compile, lint, format:check, unit, build, smoke, integration) except the M0
environment failure above; the measured numbers reported with the exact command that produced them;
no extension behaviour change; nothing released.
