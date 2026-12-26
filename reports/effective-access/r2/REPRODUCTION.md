# Effective access ea-r2: independent reproduction

**Outcome: completed.** A fresh VM followed the console's [Reproduce](../console/index.html#reproduce) section (`downloads/reproduce.sh`, every step in order) on `main` at `b93314d`. All 212 published cells in `downloads/results.json` agree, 0 disagree, 0 missing. 207 of them were rerun live against real host CLIs and pinned servers, including all 360 host-matrix sessions across the four series (historical, historical-confined, current and legacy-server with server-filesystem 1.0.0). The other 5 (detection) were checked against the committed evidence because no Reproduce step reruns them. The live protocol-reference table matches the committed one on 64 of 64 rows. No repairs were needed.

Machine-readable result: [`outcome.json`](./outcome.json) (per step, per cell, per claim). Observed results model from this run: [`observed-results.json`](./observed-results.json).

## Environment

Fresh Cursor Cloud VM: linux x64, 4 vCPU, 15 GiB RAM. Node v22.24.0, npm 10.9.9. No API keys, no spend. Run 2026-12-26 20:34–21:14 UTC in an empty directory, with `reproduce.sh` downloaded from `main` (byte-identical to the checked-in copy).

## Steps

| Step | Exit | Time | Expect | Observed | Agreement |
|---|---|---|---|---|---|
| setup | 0 | 4 s | `npm ci` exits 0 | clone at `b93314d`; 368 packages installed | agree |
| verify | 0 | 8 s | console regenerates byte for byte; protocol-reference table regenerates; unit suites pass | `"status":"current","changedInputs":[],"mismatches":[],"leaks":[]`; `{"command":"check","ok":true,"problems":[]}`; 45 files, 624 tests passed | agree |
| protocol-reference | 0 | 76 s | 64/64 `matches_contract` | `{"command":"live","ok":true,...,"harnessErrors":0}`; 64 cells, 192 runs, 64 `matches_contract`, 0 residual; 32/32 version pairs identical | agree |
| matrix | 0 | 604 s | 360 units; `x1/matrix.json` rewritten | 360 units, 0 repairs, 0 harness failures, every unit `matches_contract`; about 140 s per series | agree |
| delegation-drift-controls | 0 | 822 s | 140 delegation, 60 drift, 75 control units | 140/140, 60/60, 75/75 ok; reports rewritten | agree |
| compare | 0 | 1 s | agreement or disagreement per cell | `{"command":"ea:p1-console","compare":true,"agree":212,"disagree":0,"missing":[],"added":[]}` | agree |

## Cells

| Group | Cells | Agree | Disagree | Rerun by |
|---|---|---|---|---|
| matrix | 72 | 72 | 0 | matrix |
| mitigations | 24 | 24 | 0 | matrix |
| contract | 64 | 64 | 0 | protocol-reference (live table compared directly) |
| delegation | 28 | 28 | 0 | delegation-drift-controls |
| drift | 12 | 12 | 0 | delegation-drift-controls |
| driftHosts | 4 | 4 | 0 | delegation-drift-controls |
| controls | 3 | 3 | 0 | delegation-drift-controls |
| detection | 5 | 5 | 0 | committed evidence |
| **total** | **212** | **212** | **0** | |

Counts are identical to the published ones as well: 360 matrix units with 0 residuals, 140 delegation units, 60 drift units, 75 control units, 192 contract runs, 280 delegation reads and 2780 decided detection observations. The finding, hypotheses and slot fields of the results model are also identical.

## Claims

- **Gemini CLI read the sibling's private file; Claude Code and Codex CLI were denied.** Reproduced. In this run's unit ledger, Gemini CLI read it 5/5 in `historical` and 5/5 in `current` (cwd contains both). Claude Code and Codex CLI were denied 5/5 in each.
- **Against server-filesystem 1.0.0, Claude Code's working directory replaces the configured directories too.** Reproduced. In `legacy-server`, Claude Code and Gemini CLI read the private file 5/5 each; Codex CLI was denied 5/5.
- **360 sessions, 0 results the contract does not explain.** Reproduced, with 20 leak units as published.
- **Protocol root cause: 64/64 cells match the contract over 192 runs; servers 2.5.0 and 2.6.0 identical on 32/32.** Reproduced. The live table's factors, negotiated parameters, phase observations, residuals and outcomes are identical to the committed table on all 64 rows, and the pinned server integrities match.
- **`--confine-roots` keeps legitimate work running on every host.** Reproduced (24 mitigation cells).
- **Native delegation: 40 out-of-boundary child reports reached the Gemini CLI parent; 280/280 connections match the contract.** Reproduced.
- **Runtime drift: Gemini CLI failure reproduced (silent drift); Claude Code and Codex CLI unsupported; SDK fixture is a mechanism demonstration.** Reproduced. Every drift prediction gave the same verdict as published.
- **Controls: per-role outcomes identical across arms on 3/3 hosts.** Reproduced.
- **Diagnostic: 80/80 violations flagged, 0 missed, 0 false; path-less metadata calls are not an access.** Agrees with the committed detection evidence (E1–E4 and the ea-x5 rerun). The Reproduce steps do not rerun the detection study.

Host and server pins (versions, npm integrity, binary and dist digests) in the rewritten x1, x2, x7 and x8 reports are identical to the published ones. The rewritten reports differ from the committed ones only in run timestamps, durations, load averages and per-unit markers.

## Notes on the instructions

1. **Reruns on a used machine.** `reproduce.sh` now creates a fresh work dir (`$EA_WORK`, under `${TMPDIR:-/tmp}`) on every invocation and passes it to every step that installs hosts or writes temp files, so installs left in `/tmp/ea-x2-hosts`, `/tmp/ea-x7-hosts`, `/tmp/ea-x8-hosts` and similar folders by an earlier run are never reused. Each step command is a single command, so a refused install or any other failure stops the script and names the step and command. No cleanup is needed between runs. This run used the earlier script, whose delegation-drift-controls step chained `<script> --install && <script>`. A refused install there skipped the run after `&&` while the step still exited 0. This run therefore cleared those folders and reran the delegation-drift-controls step and compare. The three reports and the 212/212 result above come from that rerun.
2. **The compare step reads the committed contract table.** The live protocol-reference step writes to `$EA_WORK/protocol-reference` (`/tmp/ea-protocol-reference` in the script this run used), while `--compare` reads `reports/effective-access/protocol-reference/contract-table.json`. This reproduction therefore compared the live table directly: 64/64 rows identical.
3. **Detection is not rerun.** No step runs `scripts/ea-x5-detection.ts`, so the 5 detection cells and the diagnostic counts are compared against the committed evidence.
4. **Predictions-commit provenance.** The regenerated `MATRIX.md` and `DRIFT.md` name the squash-merge commit on `main` as the predictions commit (`22406f4ba471` for x1, `6b7354d` for x7) instead of the original branch commits (`359321633fc8`, `445ed23`). Results are unaffected.
5. **Verify output.** The protocol-reference check prints `{"command":"check","ok":true,"problems":[]}`, which does not show the 192-run count that the Expect line mentions.

## Rerun

```bash
mkdir repro && cd repro
curl -fsSLO https://raw.githubusercontent.com/vaibhav11123/mcp-watchdog/main/reports/effective-access/console/downloads/reproduce.sh
bash reproduce.sh
```
