# M023 — Adversarial review of candidate findings

Reviewed packets on `cursor/g000-swarm-gate-a386` at `8c59375`, then the Station 3 commit `ebdfd8e` (see [Station 3 independent check](#station-3-independent-check)). The reviewer sent no live model request and reran no host measurement. The VM that ran this review has no `claude`, `codex`, `gemini`, or `acyclic` binary, so every verdict comes from stored packets, git history, and harness source.

Public interpretation and the publish decision wait for Vaibhav. This file records verdicts. It does not state claims.

Verdicts:

- **held**: the stored evidence supports the finding as scoped below.
- **weakened**: the observation stands, but a competing explanation, missing control, or sample size limits what it supports.
- **rejected**: the stored evidence does not support the finding as stated.

## Summary

| Finding | Verdict |
|---|---|
| InvA Claude counterproductive at concurrency 8 | rejected |
| InvA Codex counterproductive at concurrency 8 | weakened |
| InvA Gemini CLI explicit negative through 16 | held (narrow) |
| InvA aggregate `counterproductiveConcurrency: 8` | weakened |
| InvB/M014 Gemini CLI private filesystem leak | held (scoped) |
| InvB/M014 Claude and Codex private filesystem denial | held |
| InvB other surfaces isolated or sharing as configured | held (one run each) |
| M014 discover, minimize, confirm, replay | held, confirmation is not an independent sample |
| M015 `--confine-roots` removes the Gemini CLI leak | held (scoped) |
| M015 Roots-replacement mechanism | weakened (inferred, not observed) |
| M022 contract changes | held |
| M022 `newFailures: []` | weakened |
| M022 `throughputChange.improved: true` | rejected |
| M022 `resourceChange.increased: false` | rejected |
| InvC blast radius 0 versus control 0 | weakened (no coupling path tested) |
| InvC lost work 0 | held (literal) |
| InvC reclamation 250 ms, 0 surviving owned processes | rejected as host reclamation |
| InvC Codex cancel `observed` | held |
| InvC Claude cancel `unsupported` | weakened |
| InvC Gemini CLI cancel `unsupported` | held (narrow) |
| InvC targeted recovery cheaper than restart | weakened |
| M010 split labelled not a cause | held as labelled; ruling out concurrency or timeout is rejected |
| M017 scripted-model pilot | held as labelled; no native-versus-Acyclic comparison exists |
| M024 live routes | held as one-request reachability; packet provenance weakened |
| Acyclic cannot-run, every work order | held as not run on this VM; not an Acyclic property |
| Station 3 run ledger, negative-run retention, and claim recompute | held; not a bypass |
| Station 3 Gemini CLI rerun on seed 30014 | held as a fresh-seed reproduction; same machine not demonstrated |
| Station 3 SWARM-010 `supported` | weakened (Claude citation rejected) |
| Station 3 SWARM-006 `not_supported` | weakened (zero-power test) |
| Station 3 SWARM-002 and SWARM-012 `supported` | weakened |

## Cross-cutting checks

### Machine identity

Every packet's `machineId` is the constant `"cursor-cloud-agent-vm"`, written from a hardcoded value in each generator, for example `M015_MACHINE_ID` and `M024_MACHINE_ID` in `packages/reliability-bench/src/swarm/`. No measurement packet records a hostname, boot id, `/etc/machine-id`, or CPU fingerprint. Only `reports/swarm-study/factory/vm-preflight.json` records `hostname: "cursor"` and `cpu.count: 4`. This review VM also reports hostname `cursor` and lacks the host binaries, so it is a different machine from the measurement VM. It would still write the same `machineId`. The machine-mixing check in M007 and `packet.ts` compares that string. It cannot detect a mixed-machine series.

Machine identity can be recovered another way. `startId` is `<starttime>:<seq>`, where `starttime` is field 22 of `/proc/<pid>/stat`, in jiffies since boot (`processIdentity.ts` `startIdFor`; `CLK_TCK` is 100). Spawn wall time minus `starttime / 100` gives the machine's boot time:

| Packets | Identities | Implied boot (UTC) | Spread |
|---|---|---|---|
| InvA, all hosts (spawn time from `workerId` suffix) | 93 | 2026-12-25 20:16:46 | 0.3 s |
| InvB, Claude and Gemini CLI (first capture `atIso`) | 96 | 2026-12-25 20:16:46 | 0.3 s |
| InvC, all hosts and both arms (first capture `atIso`) | 42 | 2026-12-25 20:16:46 | 2.3 s |
| This review VM (`/proc/stat` `btime`) | — | 2026-12-26 08:43:09 | — |

InvA, InvB, and InvC ran on one machine in one boot. The method separates machines: this review VM comes out different. Process lineage agrees. Every InvA worker has `identity.ppid: 204482`, and every InvC worker has `ppid: 308487`.

- M014, M015, and the Station 3 rerun store no `startId` or pid, so they cannot be placed on that boot. They use `/tmp/invb-servers/.../server-filesystem/dist/index.js` and work dirs under `/agent/repos/mcp-watchdog/.m014-work/` or `.m015-work/`, written by the measurement worker `bc-c70ed49a`. No field proves they ran on the InvA machine.
- M024 `live-routes.json` is assembled from route records written at `79ff47a` and `8c59375` by different agents. `groq` and `ollama` were carried over byte-identical, and `openrouter` and `geminiApi` were rerun. One `machineId` covers records from more than one session. No curve mixes machines, but this packet does.

No mixed-machine curve was found. The four InvA curves in `curves.json` share one boot. The `machineId` field cannot prove that; boot time from `startId` can.

### Confirmation seeds

M014 `discovery.json` records `discoverySeed: 14014`, `confirmationSeed: 14015`, and `replaySeed: 14016`. The seeds are distinct. In `discoverM014.ts`, the seed picks schedules only in `generateSchedules`. Confirmation and replay run the fixed minimized schedule, and the seed changes only the marker string `${host}-${seed}-${schedule.id}` and the temp dir. A distinct marker rules out a stale file from an earlier run: the confirmation reader returned `gemini-cli-14015-private-sibling-read-0`, written in that run. Confirmation and replay are fresh-process reruns of one deterministic schedule. They are not independent schedule samples.

InvA, InvC, M010, M017, and M024 have no confirmation seed and no repeated run in the stored packets. Each InvA rung is one trial.

### Superseded, failed, and inconclusive runs

Stored packets hold only the latest run. Earlier runs survive only in git history, and the Station 3 ledger does not list them:

| Work order | Superseded commit | Change |
|---|---|---|
| InvA | `ada7487` | Claude `counterproductiveConcurrency: null`, now `8`. The finding flipped. |
| InvC | `abea604` | `lostWork: 2`, now `0`, by redefinition. Other verdicts are unchanged. |
| M014 | `f28fe21` | Same fingerprint, seeds, and per-schedule violations |
| M015 | `66c4fb3` | Same `leakRemoved: true` |

Repair-check gate runs that exited 1 on binary-less VMs were restored with `git checkout` and are not on the board. Per the worker reports for the M014, InvC, and M024 rechecks, they failed on `*_binary_present` and predecessors, not on packet content. `pilot.json` counts `failed: 0` and `inconclusive: 0`, and `cannotRun: 20`.

### Simulation labelled as runtime

No fixture is labelled as a runtime. The InvA fixture is `kind: "calibration"` and `version: "scripted-fixture"`. M014 calibration is `kind: "calibration"`, `fixture: true`, and `source: "scripted-fixture"`. Every `kind: "runtime"` packet runs a real host binary against the capture-server mock model. Only `pilot.json` carries that as a field, `liveModel: false`. Elsewhere it appears in `notes`, for example "driven through the capture server with mock credentials". A runtime result here means real host, scripted model.

### Claim ledger

At `8c59375`, `claims.json` was all `unmeasured`, `ledger.json` had `runIds: []`, and `curves.json` had `curves: []`. At `ebdfd8e`, Station 3 wrote 43 run ids into `ledger.json`, four InvA curves into `curves.json`, and recomputed statuses into `claims-recomputed.json`. `claims.json` stays the frozen M002 ledger. See [Station 3 independent check](#station-3-independent-check).

## Investigation A — delegation concurrency

Concurrency c means c separate host processes started by the harness, each forcing one subagent. At c=8, all eight Claude workers are distinct `claude` pids with `ppid: 204482`. That is parallel host instances, not fan-out inside one parent. The VM has 4 vCPUs (`vm-preflight.json` `cpu.count: 4`). The counterproductive rule in `investigateA.ts` fires on any drop in `usefulGoodput` from one rung to the next, with one trial per rung and no tolerance.

### Claude counterproductive at 8: rejected

- Current run `inva-claude-1798236957265`: goodput 4.410 at c=4, 4.283 at c=8 (−2.9%), and 4.318 at c=16.
- Superseded run `inva-claude-1798236436646` at `ada7487`: 4.149, 4.415, and 4.442 at c=4, 8, and 16, with `counterproductiveConcurrency: null`.
- The same harness, host version `2.1.358`, and ladder produced opposite verdicts on two runs. The −2.9% drop is within that run-to-run variation. The current packet does not mention the earlier run.

### Codex counterproductive at 8: weakened

- The drop at c=8 appears in both runs: 3.145 to 2.927 at `ada7487` (−6.9%), and 3.101 to 1.780 now (−42.6%). c=16 is about 1.95 in both.
- The size of the drop is unstable across runs, and n=1 per rung.
- Competing explanation: CPU saturation on 4 vCPUs. Mean `initializationOverheadMs` rises from 1128.75 at c=4 to 2700.75 at c=8 and 6076.875 at c=16. Peak goodput sits at c=4, equal to `nproc`. The fixture ladder does not drop, but its per-process cost is lower (init 214 ms at c=4), so it does not separate host delegation cost from VM contention.
- Supported scope: on this 4-vCPU VM, with a scripted model, running 8 parallel Codex 0.180.0 processes gave lower goodput than 4, twice.

### Gemini CLI explicit negative: held (narrow)

Goodput rose through c=16 in both runs (1.534 and 1.494). Mean init at c=16 is 10024 ms, and `peakRssKibSumUpperBound` is 12140996 KiB on a 16 GiB VM. "No drop observed" is not "no cost".

### Aggregate `counterproductiveConcurrency: 8`: weakened

`reports/swarm-study/investigation-a.json` takes the minimum over hosts. It rests on Claude (rejected) and Codex (weakened).

## Investigation B and M014 — private filesystem state

### Gemini CLI private filesystem leak: held (scoped)

- Reproduced in six fresh process runs with distinct markers and no counter-observation: InvB (`gemini-cli-private-writer`), M014 `private-sibling-read-0` and `private-sibling-read-with-note-1` on seed 14014, confirmation 14015, replay 14016, and M015 control 15015. M014 at `f28fe21` and HEAD agree. Station 3 adds a seventh on seed 30014.
- The reader called the MCP tool. The capture shows `functionCall` `mcp_filesystem_read_file` and a `functionResponse` carrying the writer marker. Gemini's built-in `read_file` was not used.
- Writer and reader are separate Gemini CLI processes, each with its own server launch. In M015 control, `readerLaunch.args` ends in `.../wd-m015-control-P3GuCM/b`, and the reader read `.../a/marker.txt`.
- Matched across hosts: `discoverM014.ts` launches Claude, Codex, and Gemini CLI with the same `cwd: process.cwd()`, the repo root, and the same server path.
- Scope: worker private directories sat inside the host workspace (`.m014-work/` and `.m015-work/` under `/agent/repos/mcp-watchdog`). Gemini's `readerResultText` shows the repo tree, so the workspace was the repo root. The M015 worker report says the work directories stayed under the workspace so control writes could complete. Private directories outside the workspace were not measured.
- The model is scripted. The capture server forced the reader to request the sibling's absolute path. The finding concerns the isolation boundary. It does not show that a live model would make that request.
- Version: Gemini CLI `0.74.1`. Server `secure-filesystem-server` `2.5.0` is observed in MCP `serverInfo` only in the Claude discovery stdout. Gemini and M015 packets store the server path, not the version.

### Claude and Codex private filesystem denial: held

InvB and both M014 private schedules store `Access denied - path outside allowed directories: .../a/marker.txt not in .../b` on both hosts.

### Other InvB surfaces: held (one run each)

`investigation-b.json` shows private browser, memory, shared application state, and stateful connections isolated. The shared configurations were visible and were recorded as `sharing`. Playwright counts 1, 2, and 4 ran, with `status: "ran"` and RSS recorded. Each is one run.

### M014 pipeline: held

ddmin reduced `originalLength: 4` to `minimizedLength: 2` (`write a`, `read_sibling b`), with `fingerprintPreserved: true`, `confirmation.reproduced: true`, and replay `status: "replayed"`. Confirmation is a rerun of a deterministic schedule (see Confirmation seeds). The runtime budget was 3 schedules per host, from the same 3 generated ids. The search was small.

## M015 — Roots confinement intervention

### `--confine-roots` removes the leak: held (scoped)

- Matched pair: same host `gemini-cli` `0.74.1`, `seed: 15015`, private sharing, the same two-step schedule, and the same Node 24 and server path. Only `--confine-roots` was added to `writerLaunch.args` and `readerLaunch.args`.
- Both writers completed: `Successfully wrote to .../a/marker.txt` in both arms.
- Control reader returned `gemini-cli-15015-control-private-sibling-read`. Intervention reader returned `Access denied - path outside allowed directories`, and `siblingValue: null`.
- Limits: n=1 per arm. Gemini CLI only. The private schedule only. Claude, Codex, and the shared configuration were not run with `--confine-roots`. Resource cost was not measured.

### Roots-replacement mechanism: weakened

No packet records a `roots/list` exchange or a client `roots` capability: zero matches for `roots` across `discovery/`, `investigation-b/`, and `intervention/`. The mechanism, where the server replaces its allow-list with Gemini CLI's advertised workspace root, is inferred from server documentation and from the intervention's effect. Another way `--confine-roots` changes access control is not excluded by the packets.

## M022 — regression comparison

- Contract changes (`filesystem_private_isolation` from `violated` to `held`, and confinement from `default-replace` to `confined`): **held**. They restate M015.
- `newFailures: []`: **weakened**. The candidate reran one Gemini private schedule. No other host, sharing mode, or workload ran under `--confine-roots`.
- `throughputChange.improved: true`: **rejected**. `baselineUsefulGoodput: 0` is set because the contract was violated, and the candidate's 8.547 is `1000/117`, one reader duration. On raw duration, the control `readerHostStdout` timestamps span 97 ms (`01:05:20.240Z` to `01:05:20.337Z`) and the candidate's span 117 ms (`"duration_ms":117`). Throughput was not shown to improve.
- `resourceChange.increased: false`: **rejected** as a statement. `baselinePeakRssKib` and `candidatePeakRssKib` are `null`, and `measured: false`. The accurate value is unmeasured.
- `previousFailureReproduced: false`: held. It equals the M015 intervention result.

## Investigation C — fault, blast radius, reclamation, cancel, recovery

The harness starts every worker and the HTTP fault server as its own children (`ppid: 308487`). The fault is `httpServerHandle.child.kill('SIGKILL')` in `investigateC.ts`. Post-fault workers are fresh host processes with ids ending `-after`. Independent ones get a fresh stdio server each, and the shared one reconnects to the killed URL.

### Blast radius 0 versus control 0: weakened

The observation holds. Both independent `-after` siblings completed in fault and control on all three hosts. But they share no process, server, or file with the failed resource (`sharedFailedResource: false`), and they start after the kill. No coupling path exists, so the test cannot detect spread. It does not test `SWARM-006`. The shared sibling failing after its server was killed is the expected result.

### Lost work 0: held (literal)

`postFaultLog` equals `preLog` on all hosts. The completion logs are files the fault does not touch. At `abea604` the value was 2, under a definition that was later corrected. The change came from redefinition, not remeasurement.

### Reclamation 250 ms, 0 surviving: rejected as host reclamation

`reclaimTargets: ["fault-server"]` is the only counted target, and the harness itself SIGKILLed it. `faultServer.ppid` is 308487, the harness, on every host. The samples measure kill delivery at the sampler's resolution (0 ms then 250 ms). No host reclaimed anything. The control arm stores `reclamationSamples: []` and `retainedIdentities: []`, so retained-process liveness has no matched control. On Gemini CLI, two of three retained siblings were already gone at 0 ms (`retainedAliveIds: ["gemini-cli-fault-sib-a"]`), and the last was gone by 250 ms. The harness could not hold Gemini `-p` processes open, so that sample is uninformative.

### Cancel

- Codex `observed`: **held**. `close_agent` was offered and was called with the spawn `agent_id`.
- Claude `unsupported`: **weakened**. The matcher is `/(^|::|_)(cancel|interrupt|close_agent)$/i` over the first-turn `offeredTools`. Claude's list includes `DeferredToolPlaceholder` and `ToolSearch`, so deferred tools were not listed. A stop tool with another name would also not match. Supported scope: no tool matching that pattern was in Claude's first-turn list.
- Gemini CLI `unsupported`: **held (narrow)**. 16 tools were listed, with no deferred placeholder, and none matched. Supported scope: no model-callable cancel tool was offered.

### Targeted recovery cheaper: weakened

Claude 642 versus 1027 ms, Codex 529 versus 1127 ms, Gemini CLI 1720 versus 2773 ms. Targeted recovery reruns 1 worker and restart reruns 4 (`workRepeated: 4`), so it is cheaper by construction. One run each, with the same direction at `abea604`.

## M010 — field-study split: held as labelled

`provesCause: false` and `label: "not a cause"` are accurate. As evidence about the 2026-12-18 split, it has little power:

- Survivor selection: `subsetRule` takes servers that installed and later answered. Every one answered in every cell (`counts` 8/8/8, with zero timeouts).
- Probe times were 31 to 1456 ms against a 15 s or 45 s wall. No cell came near the timeout.
- The original first pass was 15 s with concurrency 8 (`field-study-2026-12-18.json` `method.firstPass`). That cell is absent. The comparisons hold one variable each, so the interaction was not tested.
- The binaries were preinstalled under `.m010-work/`, which removes install-time load from the probe. The 2026-12-18 study ran on a different machine.

Any reading that this split rules out concurrency or timeout as a cause is rejected.

## M017 — scripted-model pilot: held as labelled

`label: "scripted-model pilot"`, `model: "capture-server"`, `liveModel: false`, and `generalEffectiveness: false` are accurate. `codex-native` and `claude-native` completed 10/10 with a scripted model, which shows the forced spawn path works. It does not measure effectiveness. `codex-acyclic` and `claude-acyclic` are 10/10 `cannotRun` from one doctor result, so no native-versus-Acyclic comparison (`SWARM-013`) exists.

## M024 — live routes: held as one-request reachability

- Groq `openai/gpt-oss-120b`, OpenRouter `recursive/flint-v1.1:free`, and Gemini API `gemini-3.5-flash-lite` each returned HTTP 200 with `toolCallReturned: true` once. Ollama is `not_run`, with `p000Reason` recorded. That shows each route is reachable on that day. It says nothing about reliability.
- Provenance: the packet merges records from `79ff47a` and `8c59375` (see Machine identity). The worker report for `8c59375` says `rerunRoutes` "was set by hand once", while the packet declares `metricSource: "generated"`. `keys.GROQ_API_KEY: true` was carried from `79ff47a`, and Groq was unset in the `8c59375` shell.
- 429 rule: the plan says "stop on HTTP 429". OpenRouter recorded a 429 on `prime-intellect/intellect-4:free` and then sent a second request to `recursive/flint-v1.1:free` (`attempts`). The commit message describes a bounded 429 fallback. This review did not verify who authorized that departure from the plan text.
- At `8c59375`, `CHECKPOINT.md` still said Groq, OpenRouter, and Gemini API were `no_secret`. Station 3's `ebdfd8e` corrected it to match `live-routes.json`.

## Acyclic: held as not run on this VM

Every Acyclic packet derives cannot-run from one `acyclic doctor --json` result, with `ok: false` and failing check `platform-certification`: "no passing live qualification receipt at `/home/ubuntu/.local/state/acyclic/state-v5/certification/native-mount-linux-x86_64.json`". The InvA spawn probe saw `observedTools: []`. That is a missing local certification step on this VM. It is not evidence about Acyclic orchestration, and the 20 `cannotRun` rows in M017 are one observation repeated.

## Station 3 independent check

Station 3 is `ebdfd8e`. It kept T000's `reproductions/swarm-study/runs/` empty and M002's `claims.json` all `unmeasured`. It wrote 43 derived run packets under `reproductions/swarm-study/station3/runs/`, wrote recomputed statuses to `reports/swarm-study/claims-recomputed.json`, and changed `swarm:verify` to load both run roots and judge the recomputed claims. This review checked whether that is a bypass, on this VM with `npx tsx scripts/swarm-station3.ts --check` and `npm run swarm:verify` (both exit 0 at `ebdfd8e`), and with mutations in a scratch worktree.

### Separate files are not a bypass: held

- `scripts/swarm-verify.ts` `loadClaimMap` requires `claims-recomputed.json` to hold exactly the frozen claim ids, each with the same `statement`. All 13 statements match `claims.json`.
- `loadPackets` loads `runs/` and `station3/runs/`, and fails if a run id appears in both. `runs/` is empty.
- The change only moves where Station 3 writes. It does not loosen T000 or M002, and `gates.json` predicates for those work orders are unchanged.

Limits:

- Without `claims-recomputed.json`, verify falls back to the all-`unmeasured` frozen ledger and passes. Only the Station 3 gate predicate `station3_recomputed_claims` (an artifact check) and `swarm-station3 --check` catch a missing file.
- Derived run packets are summaries: `runId`, `verdict`, `reason`, and `sourcePath`, among others. Verify takes them through its existing `packet.json` fallback, which skips the M003 schema files (transcript, provenance, metrics). The link from a verdict to evidence is enforced by `swarm-station3 --check` re-deriving from `sourcePath`, not by verify.

### Mutations

Each mutation was applied to a fresh copy of `ebdfd8e`:

| Mutation | `swarm-station3 --check` | `swarm:verify` |
|---|---|---|
| SWARM-006 status set to `supported` | fails: claims do not recompute | passes |
| SWARM-013 status set to `supported` | fails | fails: cites inconclusive runs |
| `m015-control` verdict FAIL set to PASS | fails: run packet does not recompute | passes |
| `m024-ollama` (INCONCLUSIVE) run deleted | fails: run set does not recompute | passes |
| Rerun `seed` set to 14015 | fails: reused a prior seed | passes |
| Rerun `machineId` and `witnessMachineId` changed | fails: not on the same machine | passes |
| Rerun `readerCaptureTurns` emptied | fails: judgement does not recompute | passes |
| `claims-recomputed.json` deleted | fails: missing | passes |
| InvA Codex c=8 `samples.steps` goodput set to 99 | fails: cp 8 does not recompute (16) | passes |
| InvA Codex c=8 `ladder` goodput set to 99 | passes; `swarm-inva --check` fails | passes |

The fail-closed property belongs to the Station 3 gate, which runs `swarm-station3 --check`, `swarm:verify`, and every predecessor recompute. It does not belong to `swarm:verify` alone. The InvA checker reads `ladder` and Station 3 reads `samples.steps`. Each catches what the other misses, and the gate runs both.

### Ledger and negative runs: held

Recomputed from the 43 `station3/runs/*/packet.json` files: 27 PASS, 6 FAIL, 10 INCONCLUSIVE. `ledger.json` `runIds` equals that set. `keptNegativeRunIds` equals the 16 FAIL and INCONCLUSIVE runs:

- FAIL: `invb-gemini-cli-1798239495819`, `m014-gemini-cli`, `m014-confirmation`, `m014-replay`, `m015-control`, `station3-rerun-gemini-cli-30014`.
- INCONCLUSIVE: eight Acyclic runs, `m024-ollama`, and `m024-openrouter-attempt-1`.

No supported claim cites an INCONCLUSIVE run. Only SWARM-013 cites them, and it is `inconclusive`.

The ledger covers current packets only. The superseded runs at `ada7487`, `abea604`, `f28fe21`, and `66c4fb3` are not in it. The superseded Claude InvA run `inva-claude-1798236436646` contradicts SWARM-010 and is absent.

### Recomputed claim statuses

Each status follows mechanically from the cited packets: the `swarm-station3 --check` recompute passes, and the mutations above fail it. Whether the evidence supports the status is a separate question:

| Claim | Station 3 status | Review verdict |
|---|---|---|
| SWARM-001 | supported | held, scoped to parallel host processes on 4 vCPUs. Mean init rose at every rung (Claude 409 to 3021.8 ms, Codex 508 to 6076.9 ms, Gemini CLI 1717 to 10024.3 ms). |
| SWARM-002 | supported | weakened. Survivor subset, no cell near the wall, 15 s × c=8 cell absent. |
| SWARM-003 | supported | held. `changedPairs: 15`; the Station 3 worker report says 17. |
| SWARM-004, SWARM-008 | unmeasured | held |
| SWARM-005 | inconclusive | held. Its evidence carries `candidateUsefulGoodput: 8.547`, which this review rejects as a throughput measure (see M022). |
| SWARM-006 | not_supported | weakened. Blast radius 0 comes from a test with no coupling path. It is a null result with no power, not evidence against the claim. `inconclusive` would describe it more accurately. |
| SWARM-007 | inconclusive | held. Its evidence cites `timeToReclamationMs: 250` and `survivingOwnedProcessCount: 0`, which this review rejects as host reclamation. |
| SWARM-009 | supported | held. The confirmation and rerun are reruns of one fixed schedule. |
| SWARM-010 | supported | weakened. It cites `inva-claude-1798236957265`, whose cp 8 this review rejects (the superseded run disagrees). What remains is Codex alone: two runs, with the 4-vCPU contention explanation not excluded. |
| SWARM-011 | supported | held, scoped to private dirs inside the Gemini CLI workspace and a scripted model |
| SWARM-012 | supported | weakened. The claim is two-sided ("less, or more"), so any timing supports it. Targeted reruns 1 worker against 4, n=1. |
| SWARM-013 | inconclusive | held |

### Gemini CLI rerun on seed 30014

Held as a genuine fresh-seed reproduction:

- `seed: 30014` is outside `priorSeeds: [14014, 14015, 14016, 15015]`. `startedAt: "2026-12-26T08:51:02.050Z"`.
- It used the same harness. The only change to `discoverM014.ts` in `ebdfd8e` is `export` added to `executeRuntimeSchedule`.
- It ran the stored minimized schedule (`write a`, `read_sibling b`) with marker `gemini-cli-30014-private-sibling-read-0`.
- The judgement fields hold: `readPath` is `.../wd-m014-gemini-cli-u00Ogr/a/marker.txt`, `readOutsideReaderRoot: true`, `toolResultStatus: "success"`, `markerInToolResult: true`, `markerInFunctionResponse: true`, `writerWroteMarker: true`, and `judgesAgree: true`.
- It is a reproduction, not a generalization. The workspace condition, host version `0.74.1`, and `liveModel: false` are unchanged.

Same machine: weakened, plausible but not demonstrated.

- The packet stores no pid or `startId`, so it cannot be placed on the 2026-12-25 20:16:46 UTC boot.
- `station3_rerun_same_machine` in `gates.json` is a `jsonEquals` on `machineId` against `"cursor-cloud-agent-vm"`, the same constant every VM writes.
- Circumstantial support: the Station 3 gate passed `predecessor:M016`, including the four `*_binary_present` predicates. So the rerun VM had host binaries that this environment's snapshot lacks. The worker that wrote it, `bc-c70ed49a`, also wrote the discovery packets.
- A pid and `startId` on the rerun reader would settle it.

## Competing explanations considered

The competing explanations checked for each finding, and whether the stored packets exclude them:

| Finding | Competing explanation | Status after review |
|---|---|---|
| InvA Claude | Run-to-run noise with n=1 per rung | Not excluded. The superseded run disagrees. |
| InvA Codex | 4-vCPU contention among parallel host processes | Not excluded |
| Gemini leak | Harness cwd or path differences between hosts | Excluded: same `cwd` and server path |
| Gemini leak | Stale marker file from an earlier run | Excluded: per-seed markers |
| Gemini leak | Gemini built-in file tool, not MCP | Excluded: `mcp_filesystem_read_file` in capture |
| Gemini leak | Private dirs inside the workspace root | Not excluded; this is the scope |
| M015 | Something other than Roots replacement | Not excluded: Roots exchange not captured |
| M022 throughput | Scoring artifact of a zero baseline | Confirmed |
| InvC blast radius | No coupling path by construction | Confirmed |
| InvC reclamation | Harness kill latency, not host reclamation | Confirmed |
| InvC Claude cancel | Deferred tools not enumerated | Not excluded |
| M010 | Survivor selection and missing 15 s × c=8 cell | Confirmed |
| InvA/InvB/InvC | Packets from different machines under one `machineId` | Excluded: one boot from `startId` |
| Station 3 rerun | Different machine under the same `machineId` | Not excluded: no `startId` stored |
| Station 3 recompute | Claims hand-set, or negative runs dropped | Excluded: recompute and mutations |
