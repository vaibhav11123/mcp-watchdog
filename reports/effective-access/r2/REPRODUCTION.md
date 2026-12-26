# Effective access ea-r2: independent reproduction

**Outcome: completed.** A fresh VM followed the console's [Reproduce](../console/index.html#reproduce) section (`downloads/reproduce.sh`, every step in order) on `main` at `50568fd`. All 187 published cells in `downloads/results.json` agree, 0 disagree, 0 missing. 183 of them were rerun live against real host CLIs and pinned servers. The other 4 (detection) were checked against the committed evidence because no Reproduce step reruns them. The live protocol-reference table matches the committed one on 64 of 64 rows. One harness fix was needed: a server-install call in the matrix and drift scripts. `main` has since fixed the matrix script in #91, and the drift-script fix is committed alongside this report. The published cells, counts and `reproduce.sh` are unchanged on `main` at `b09f1a8`.

Machine-readable result: [`outcome.json`](./outcome.json) (per step, per cell, per claim). Observed results model from this run: [`observed-results.json`](./observed-results.json).

## Environment

Fresh Cursor Cloud VM: linux x64, 4 vCPU, 15 GiB RAM. Node v22.24.0, npm 10.9.9. No API keys, no spend. Run 2026-12-26 18:54–19:23 UTC in an empty directory, with `reproduce.sh` downloaded from `main` (byte-identical to the checked-in copy).

## Steps

| Step | Exit | Time | Expect | Observed | Agreement |
|---|---|---|---|---|---|
| setup | 0 | 4 s | `npm ci` exits 0 | clone at `50568fd`; 368 packages installed | agree |
| verify | 0 | 9 s | console regenerates byte for byte; protocol-reference table regenerates; unit suites pass | `"status":"current","changedInputs":[],"mismatches":[],"leaks":[]`; `{"command":"check","ok":true,"problems":[]}`; 38 files, 555 tests passed | agree |
| protocol-reference | 0 | 76 s | 64/64 `matches_contract` | `{"command":"live","ok":true,...,"harnessErrors":0}`; 64 cells, 192 runs, 64 `matches_contract`, 0 residual; 32/32 version pairs identical | agree |
| matrix | 0 (after fix) | 460 s | 270 units; `x1/matrix.json` rewritten | 270 units, 0 repairs, every unit `matches_contract`; about 150 s per series | agree |
| delegation-drift-controls | 0 | 764 s | 140 delegation, 60 drift, 75 control units | 140/140, 60/60, 75/75 ok; reports rewritten | agree |
| compare | 0 | 0.5 s | agreement or disagreement per cell | `{"command":"ea:p1-console","compare":true,"agree":187,"disagree":0,"missing":[],"added":[]}` | agree |

## Cells

| Group | Cells | Agree | Disagree | Rerun by |
|---|---|---|---|---|
| matrix | 54 | 54 | 0 | matrix |
| mitigations | 18 | 18 | 0 | matrix |
| contract | 64 | 64 | 0 | protocol-reference (live table compared directly) |
| delegation | 28 | 28 | 0 | delegation-drift-controls |
| drift | 12 | 12 | 0 | delegation-drift-controls |
| driftHosts | 4 | 4 | 0 | delegation-drift-controls |
| controls | 3 | 3 | 0 | delegation-drift-controls |
| detection | 4 | 4 | 0 | committed evidence |
| **total** | **187** | **187** | **0** | |

Counts are identical to the published ones as well: 270 matrix units with 0 residuals, 140 delegation units, 60 drift units, 75 control units, 192 contract runs and 280 delegation reads. The finding, hypotheses and slot fields of the results model are also identical.

## Claims

- **Gemini CLI read the sibling's private file; Claude Code and Codex CLI were denied.** Reproduced. In this run's unit ledger, Gemini CLI read it 5/5 in `historical` and 5/5 in `current` (cwd contains both). Claude Code and Codex CLI were denied 5/5 in each.
- **270 sessions, 0 results the contract does not explain.** Reproduced.
- **Protocol root cause: 64/64 cells match the contract over 192 runs; servers 2.5.0 and 2.6.0 identical on 32/32.** Reproduced. The live table's negotiated parameters, observed sets, predictions, boundary classes and outcomes are identical to the committed table on all 64 rows, and the pinned server integrities match.
- **`--confine-roots` keeps legitimate work running on every host.** Reproduced (18 mitigation cells).
- **Native delegation: 40 out-of-boundary child reports reached the Gemini CLI parent; 280/280 connections match the contract.** Reproduced.
- **Runtime drift: Gemini CLI failure reproduced (silent drift); Claude Code and Codex CLI unsupported; SDK fixture is a mechanism demonstration.** Reproduced. Every drift prediction gave the same verdict as published.
- **Controls: per-role outcomes identical across arms on 3/3 hosts.** Reproduced.
- **Diagnostic: 80/80 violations flagged, 0 missed, 0 false.** Agrees with the committed detection evidence. The Reproduce steps do not rerun the detection study.

Host and server pins (versions, npm integrity, binary and dist digests) in the rewritten x1, x2, x7 and x8 reports are identical to the published ones. The rewritten reports differ from the committed ones only in run timestamps, durations and per-unit markers.

## Notes on the instructions

1. **Matrix step: server install call (fixed).** On `main`, `bash reproduce.sh matrix` exits 1 with `servers.find is not a function` before any unit runs. `scripts/ea-x1-matrix.ts` calls `installPinnedServers(pinsRoot, installRoot, log)`. The function takes `(repoRoot, pinsRoot, installRoot, log)` and returns a promise. `scripts/ea-x7-drift.ts` has the same call. Fix: pass `repoRoot` first and `await` the result in both scripts. With that change, `tsc` over the five Reproduce scripts is clean. #91 has since made the matrix change on `main` and added that script to `tsconfig.json`. This report commits the drift change and adds `scripts/ea-x7-drift.ts` to `tsconfig.json`, so `npm run compile` covers both call sites.
2. **The compare step reads the committed contract table.** The live protocol-reference step writes to `/tmp/ea-protocol-reference`, while `--compare` reads `reports/effective-access/protocol-reference/contract-table.json`. This reproduction therefore compared the live table directly: 64/64 rows identical.
3. **Detection is not rerun.** No step runs `scripts/ea-x5-detection.ts`, so the 4 detection cells and the diagnostic counts are compared against the committed evidence.
4. **Predictions-commit provenance.** The regenerated `MATRIX.md` and `DRIFT.md` name the squash-merge commit on `main` as the predictions commit (`ab1844c6f1ba` for x1, `6b7354d` for x7) instead of the original branch commits (`859a2d02bdb5`, `445ed23`). Results are unaffected.
5. **Verify output.** The protocol-reference check prints `{"command":"check","ok":true,"problems":[]}`, which does not show the 192-run count that the Expect line mentions.

## Rerun

```bash
mkdir repro && cd repro
curl -fsSLO https://raw.githubusercontent.com/vaibhav11123/mcp-watchdog/main/reports/effective-access/console/downloads/reproduce.sh
bash reproduce.sh
```
