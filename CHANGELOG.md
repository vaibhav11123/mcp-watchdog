# Changelog

All notable changes to **MCP Watchdog** are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- Terminal `doctor` reads every major host's MCP config: Cursor, VS Code and Copilot CLI, Windsurf, Claude Code, Claude Desktop, Codex CLI (`config.toml`) and Gemini CLI, user and project files alike, on macOS, Windows and Linux. `--host auto` (the default) checks every host with a config file; `--host <cursor|vscode|windsurf|claude-code|claude-desktop|codex|gemini>` checks one. Within a host the more specific file wins, and each server reports the file it came from and the definitions it overrode (`servers[].origin`, a `layer:<name>` finding, and "comes from …, overriding …" on a terminal). A name configured identically in several hosts is checked once; differing definitions are checked as `<name>@<host>`, and `--approve` takes the plain name or `<name>@<host>` whenever it names one server. Servers a host disables are listed and not started. Watchdog reports what the host would do: a config file that does not parse fails `doctor` (exit 1) with its line and column, and a Claude Code entry with a `url` but no `type`, which Claude Code refuses, fails with the fix (add `"type": "http"` or `"sse"`) and is not started. The JSON document adds `hosts` and a `config` section (files read, unreadable files, skipped entries with the reason, warnings such as a missing env var); env and header values never appear. The loaders live in `packages/core/src/config/` with no editor or library dependencies: a tolerant JSONC reader and a minimal TOML reader. `fix` edits Claude Code's `.mcp.json`; asked about another host's server, it names that host's file to edit and the `doctor --host` command that shows what to change.
- Agent Skill `skills/mcp-watchdog/` for coding agents (Cursor, Codex, Claude Code, VS Code Copilot). The agent runs `mcp-watchdog doctor --json`, shows the user what each check would start, reruns with `--approve` and only the servers the user named, plans a fix and applies it only after the user says yes, then reads `verification.outcome`. It teaches the `mcp-watchdog/cli/v1` document and exit codes, when to stop and ask, and never to print env or header values. Frontmatter uses only the portable Agent Skills fields. A unit test checks every command, option, env var, exit code and document key the skill names against the CLI registry and its `--help`. The npm CLI package carries the skill for its version; the VSIX does not.
- Demo on synthetic servers: `mcp-watchdog demo` in the terminal and **MCP Watchdog: Try the Demo (Synthetic Servers)** in the editor (also **Try the demo** on an empty Overview and Servers view). The demo creates a temporary project whose `.mcp.json` lists two synthetic stdio servers bundled with Watchdog: `demo-notes` (healthy) and `demo-weather` (its `WEATHER_API_KEY` left blank). It then runs the real `doctor` and `fix --yes` against that project. The probe fails, the cause is named `auth.missing`, the fix supplies the key from the demo's own environment in memory without writing it to the config, and the re-probe verifies it. Every result is labelled a simulation (`simulation: true` in the v1 document). The demo never reads or writes your MCP configs, home directory or keys, and uses no network, so it needs no `--approve`. On finish, error or Ctrl-C it stops every server it started and deletes the temporary project. The synthetic servers ship inside `dist/cli.js`, so the VSIX and the npm tarball gain no files; `npm run test:cli-package` now runs the demo from the installed tarball. The editor command runs the bundled CLI and shows the result in the **MCP Watchdog Demo** output channel.
- First run: Overview shows one review of the MCP servers Watchdog found — the command each starts or the URL it connects to, the config file it came from, env/header names with values hidden, what approval allows (how often it connects, `initialize` + `ping`, no tool calls) and what Watchdog cannot see (the editor's own MCP session). **Allow and run first check** approves and starts the first check immediately; **Choose servers…** approves a subset; **Not now** starts nothing. A changed config brings the review back with new and changed servers marked.
- Command **MCP Watchdog: Review Servers and Run First Check**, a shield action on Servers rows awaiting approval, and status bar **`Watchdog: needs review`**.
- Empty states: Overview lists where Watchdog looked for MCP config when none is found; Restricted Mode explains that nothing is read or started and links to **Manage Workspace Trust**.
- Investigations compose with Catalog Guard ([ADR 0008](docs/engineering/adrs/0008-investigation-with-catalog-guard.md)). **Investigate Server…** on a guarded server records the host's session through the guard (`host → record → guard → server`), and **Enable Catalog Guard** on a recorded server inserts the guard inside the recorder, so both enable orders give the same entry. Stopping an investigation removes only the recorder and keeps Catalog Guard; disabling Catalog Guard removes only the guard and keeps the recording running. Every edit keeps the preview, the backup and the in-place single-entry restore, and Catalog Guard writes its backup back byte-for-byte only when nothing else in the file changed since it was enabled. Watchdog's own health checks unwrap both layers and probe the server directly. A wrapper stack Watchdog does not recognise (for example the guard outside the recorder) is left untouched and the action explains why. The report marks a session recorded through Catalog Guard: `summary.json` connections carry `through_catalog_guard: true` (additive to `watchdog-report/v1`), and `index.html` and `reproduction.md` say so. Backups taken in the same millisecond no longer share a file name.
- Editor: **Investigate Server…** and **Stop Investigation & Open Report**, off by default behind `mcpWatchdog.investigation.enabled` (recordings under `mcpWatchdog.investigation.recordingsDir`). Investigate previews the `mcp.json` diff, saves a backup and routes one `stdio` server through the passive recorder; Stop restores the entry in place, diagnoses every launch recorded since the start with the bundled CLI and opens the `watchdog-report/` in an editor tab. Watchdog's own health checks connect to the real server, so only host sessions are recorded. `record` gains `--log-dir`, which writes one log per launch.
- Terminal companion contract (`mcp-watchdog/cli/v1`, [`docs/cli/contract.md`](docs/cli/contract.md), ADR 0004). Every command prints one JSON document with the same envelope: `outcome`, `exitCode`, `summary`, what Watchdog `checked`, `findings` (each marked observed, inferred or unknown, with JSON Pointer evidence, source, time, and a confidence or the reason it is unknown), `approval`, `nextAction` and `verification`. Existing keys keep their names. On a terminal the same result prints as text: what was checked, each finding, what stays unknown (always including the host's own session), and the next command. `--json` and `--text` choose explicitly; piped output stays JSON. New: `--version`, `--help` for every command (`help <command>` too), errors that name the exact next command, and a "did you mean" for mistyped commands. Commands live in `src/cli/commands/`, one module each.
- Terminal companion: `record`, `investigate`, `report --check` and `lab reproduce`. `record --log <file> -- <server>` is a passive stdio recorder a host launches as the server (env var names only, credentials scrubbed). `investigate --log <file> [--config <session.json>]` diagnoses recordings offline and exits 1 on a failing finding; `--report <dir> [--profile local|share|public]` writes a portable `watchdog-report/` with a self-contained `index.html`. `report --check <dir>` verifies a report against its manifest. `lab reproduce <id>` prints the commands that rerun the detection harness, the field study, the effective-access investigation or MCP-001 to MCP-004, and never runs them.
- Terminal CLI npm package (not published yet): `npm run pack:cli` stages `packages/cli/` with a manifest generated from the extension manifest (name `mcp-watchdog`, same version, `bin`, Node 20 or newer, no dependencies because the MCP SDK is bundled into `dist/cli.js`). `npm pack` must list exactly `package.json`, `README.md`, `LICENSE`, `bin/mcp-watchdog.mjs` and `dist/cli.js` and stay within the size budget in `packages/cli/package-budget.json` (0.6.1: 223 KB tarball, 1.05 MB unpacked). The bundle may import only Node built-ins. `npm run test:cli-package` installs the tarball offline into a temp prefix and HOME with an empty npm cache, runs `--help` and `doctor` against a dependency-free fixture MCP server over stdio and HTTP (healthy and failing configs, exit codes, JSON output, no env or header values printed, no fixture process left running), upgrades over an older build and uninstalls with no files left behind. A new CI job runs it on ubuntu-latest and windows-latest with Node 22 and on ubuntu-latest with Node 20, and the `CI` gate requires it. The release workflow runs the content gate; nothing is published to npm. README: "Install the terminal CLI".
- Capability manifest (`mcp-watchdog/capabilities/v1`, `packages/core/src/capabilities/`): one generated answer to what each Watchdog surface can do. For 19 capabilities it records a status in each environment (VS Code / Open VSX extension, source checkout, npm package, Agent Skill, MCP adapter) as `available`, `opt-in`, `experimental`, `research-only` or `unsupported`, with the evidence behind it. Statuses are derived, never hand-set: commands from `package.json` and the bundled extension's registrations, settings and their defaults, source files from the esbuild metafile of the shipped bundles, CLI commands from the built CLI's `--help`, and artifact contents from `vsce ls` and from the npm package as `npm run pack:cli` stages it. `npm run capabilities` writes `capabilities.json`; `npm run capabilities:check` and a unit test fail when it is stale, and a contributed command the bundle never registers, or research code inside a shipped bundle, fails generation. `runCapabilitiesCommand` renders it as text or `--json` for `mcp-watchdog capabilities`. ADR: `docs/engineering/adrs/0005-capability-manifest.md`.
- Model proxy (lab): each recorded exchange carries `arrivalWallMs`, when the request reached the proxy before pacing, so pacing queue delay can be separated from provider latency. The episode request budget now counts requests from admission, so concurrent requests from parallel agents can no longer overshoot it, and the token budget is rechecked after pacing.
- Fleet Doctor protocol, signed 27 Dec 2026 (IST): `reports/fleet-doctor/` holds the protocol (faults F1–F7, scenario families S1–S5, arms D0–D6, evidence states and the selective-invalidation algorithm, gates FD-G01–G10), the independent oracle spec, preregistered predictions, the free-route qualification and quota sizing, and the prior-art review. Shared lab schemas in `packages/reliability-bench/src/fleetDoctor/`: the `fleet-episode/v1` manifest (validator, canonical digest, agent-visible inventory), the `fleet-evidence/v1` observation record (extends the frozen `mcp-access-evidence/v1` receipt with per-dimension revisions, catalog fingerprint and dependencies) and the `fleet-finding/v1` finding with verifying traces. Lab-only; not in the VSIX.
- Fleet Doctor independent oracle (`packages/reliability-bench/src/fleetDoctor/oracle/`, FD-06). It scores in a separate process: `npx tsx packages/reliability-bench/src/fleetDoctor/oracle/main.ts --manifest <hidden manifest> --run <run dir>` reads the hidden manifest and the recorded history and writes `oracle-verdict.json`. Exit status is 0 when the run is scored and 1 when it fails closed. Ground truth is realized from controller barrier snapshots and the raw wire tap, and every verdict carries a witness: record seq numbers or line numbers. The verdict reports recall, precision, root-cause partition, evidence validity (citations resolve and are current at B2), withheld-stays-Indeterminate, unsafe interventions and end-to-end correctness as exact predicates, plus unnecessary remediation, adjusted Rand index and revalidation cost as metrics. There is no LLM judge. The ingest fails closed on seq gaps, a missing barrier or snapshot, a manifest digest mismatch, unscheduled mutations or an invalid submission. A manifest canary scan covers raw, JSON-escaped, base64 and hex forms in every agent-visible file. `--self-test` runs gate FD-G01: 22 wrong-answer mutants, covering all 10 signed in `oracle-spec.json`, applied across a 7-episode S1–S5 corpus are each killed by the predicate they target, 112 of 112. Lab-only; not in the VSIX.
- Fleet Doctor evidence engine (`packages/reliability-bench/src/fleetDoctor/evidenceGraph/` and `recovery/`, FD-11 to FD-13). The evidence graph tracks `fleet-evidence/v1` observations and `fleet-finding/v1` findings in the four signed states: Current, Superseded, Indeterminate and Contradicted. Revisions are attributed only from what Watchdog observes: controller process records, wire-tap notifications, recorder gaps, declared change channels, and content that changed without an announcement. A later change supersedes current-state claims and leaves historical claims Current. Recovery re-runs only the evidence that affected current claims need, with early cutoff when re-observed content is unchanged, and has a broad-restart mode for the ablation. `createEvidenceHook` is the D5/D6 interface the diagnostic tool server uses for `inspect_history` and `revalidate`. FD-13 runs a deterministic simulator over 10,000 seeded schedules in `npm run test:unit`. Incremental views equal full recomputation at every checkpoint, and no current claim stays Current on changed content or on evidence that predates an oracle change point. Each of the nine protocol edge cases is reached in at least 569 schedules. Ten input mutations pass, a silent-notification-loss control is caught, and all eight engine mutants are killed. On localized changes, selective recovery re-runs 30,344 observations where broad restart re-runs 79,737; this is a revalidation count, not a timing.
- Fleet Doctor D5 arm (`packages/reliability-bench/src/fleetDoctor/arms/evidenceAware.ts`): one concurrent agent with Watchdog's evidence-aware recovery, at the scripted-model tier. The initial phase observes every connection and files findings, including `healthy` ones, so the evidence layer tracks every connection the report covers. The final phase reads `inspect_history`, re-runs only the observations in its revalidation plan with `revalidate`, and re-derives the findings from the refreshed evidence; evidence the layer does not call Current is reported as Indeterminate. On the 40-episode development set, D5 is 40/40 end-to-end correct with selective recovery and with the broad-restart comparator (`--recovery broad`). On S4 and S5, selective recovery re-runs about 2-3 observations per episode and broad restart about 44, so D5 makes 873 diagnostic calls on those 16 episodes against 1,532 (`reports/fleet-doctor/baselines/d5-development-scripted-{selective,broad}.json`). The arms CLI runs D5 and refuses held-out splits.
- Fleet Doctor D6 arm (`packages/reliability-bench/src/fleetDoctor/arms/evidenceSwarm.ts`): a native adaptive swarm with Watchdog's evidence-aware recovery, on the same pinned Gemini CLI host as D4. The parent delegates with the host's own `invoke_agent`. Its children each have their own diagnostic server, and the parent receives the evidence states and revalidation plan on `inspect_history` and `revalidate`. At the scripted tier, the parent picks 1, 2, 4 or 8 children with the screening's delegation rule; with one, it investigates itself. Children return claims, which the parent groups into findings. In the final phase the parent continues its initial-phase session (`--resume latest`), so it knows what it claimed. It re-runs its revalidation plan and re-observes only the connections it revalidated, carrying its other findings forward. It works from what the host shows it, so it narrows `inspect_history` to one connection at a time when Gemini CLI truncates a large result, and re-reads outputs the host has masked. On the 40-episode development set, D6 is 40/40 end-to-end correct with selective recovery, with the same 2,121 diagnostic calls as D5, and 40/40 with the broad-restart comparator (`reports/fleet-doctor/baselines/d6-development-scripted-{selective,broad}.json`). On S4 and S5, broad restart on the native host makes 2,508 calls against D5's 1,532 because the host masks the larger session's earlier outputs and D6 re-reads them, so selective recovery saves more on the native host (873 calls) than in the harness loop. The arms CLI runs D6 (`--arms D6`) when the pinned Gemini CLI is installed.
- Fleet Doctor candidate-configuration input for the evidence-aware arms (`packages/reliability-bench/src/fleetDoctor/arms/candidate.ts`). `d5Driver({ model, candidate })` runs D5 under one screening candidate (factors A-F plus width), and `candidateEpisodeOptions(candidate)` sets the evidence layer's recovery mode. The knobs live in the harness and the evidence layer, so the task text, tools and budgets are the same for every candidate. They cover compact observation views (B), deduplication of identical calls within a phase (C), selective or broad recovery (D), and deterministic re-derivation after recovery (E). They also cover longest-expected-first dispatch (F) and a bound on calls in flight. Each run ends with a `screening:` note in `arm-events.jsonl` that carries its run statistics. The unsafe restamp, lossy and fingerprint-cutoff controls also run, marked as controls. On a development S4 episode, selective recovery re-runs 1 observation where broad re-runs 42, and compact views cut the model's input about threefold with every view passing integrity. Deterministic re-derivation makes no model turn after recovery. Without a candidate, `d5Driver()` is the campaign D5.
- Fleet Doctor protocol clarification PC-1, approved 27 Dec 2026 (IST), in `reports/fleet-doctor/protocol-clarifications.json`; the signed protocol text is unchanged. In an S2 episode, independent F3 faults remove the same tool on at most two connections, so broad independent failures never present the S3 shared-cause symptom. The scenario generator applies the cap with the same random draw, so only the 9 S2 development episodes that reached it change (of 1,500 compared); `validateComposition` enforces it. The FD-G02 golden regenerates with identical fingerprints, D0, D1 and D2 stay 40/40 on the development baseline, and score 9/9 on the changed episodes (`reports/fleet-doctor/baselines/pc1-development-capped.json`). The arms CLI's `--episode` takes a comma-separated list.
- Fleet Doctor baseline arms (`packages/reliability-bench/src/fleetDoctor/arms/`, FD-09), scored by the oracle on development episodes with no live model:
  - D0 is the conventional deterministic executor. Each sweep reads every connection's process, handshake, catalog and access observations through the common tools. It runs them through the extension's monitor pipeline: the spawn failure text (`enrichSpawnProbeError`), the probe-core cause catalog and state (`diagnose`, `deriveServerState`) and the tool-drift soft stop. It also reads the access policy verdict. Its final phase re-probes every connection.
  - D1 and D2 are single agents on the scripted-model tier, a deterministic stand-in behind the model port that decides each turn from its own transcript. D1 runs one tool call per model turn; D2 runs every pending call in a turn concurrently.
  - `npx tsx packages/reliability-bench/src/fleetDoctor/arms/main.ts [--arms D0,D1,D2] [--per-family N] [--out results.json]` runs the arms over a split and prints per-arm and per-family end-to-end correctness.
  - The `fd-synthetic` server now announces its effective allowed directories the way the filesystem server does, at start and after each roots update. Access inspection therefore reports the boundary of synthetic connections too, including roots-widening drift.
  - The scenario controller gives each server's start-up (initialize, the first tool list and roots adoption) its own 60 s deadline, separate from the 5 s tool-call timeout. A server that starts slowly on a busy machine is no longer recorded as down for the whole episode.
- Fleet Doctor arm interface (`packages/reliability-bench/src/fleetDoctor/arms/`, FD-09). Every protocol arm (D0 to D6) is a driver with an initial and a final phase. `runArmEpisode` runs a driver on one episode through the barriers (initial phase, B0, B1, final phase, B2) with a fresh controller and engine. It applies the shared budget (diagnostic-call cap and model-token cap, with budget_stop at a missed final-phase deadline) and attaches the evidence layer for D5 and D6. It writes `arm-events.jsonl`, `delegation.jsonl` and `usage.json` next to the tool-call log, then scores the run with the oracle in its own process. Drivers reach the nine diagnostic tools only through the stdio tool server a host CLI launches: `connect(agentId)` opens an MCP session, and `serverLaunch(agentId)` gives the launch spec for a host's MCP config. Every arm gets the same phase task text except its delegation instruction (none, fixed partition or native subagents). `runAgentLoop` is a harness agent loop behind a model port: sequential (one tool call per model turn, D1) or parallel (every call in a turn at once, D2).
- Fleet Doctor swarm arms (`packages/reliability-bench/src/fleetDoctor/arms/`, FD-10). D4 runs native Gemini CLI subagents: a real Gemini CLI parent, with the diagnostic server from `tools.serverLaunch`, delegates with the host's own `invoke_agent` to K agent definitions (1, 2, 4 or 8). Each child has its own diagnostic server and agent id, is offered only its own diagnostic tools (no `submit_finding`) plus `complete_task`, and returns its findings for the parent to merge and submit. D3 runs harness-spawned standalone workers: the harness splits the inventory into a fixed partition across K workers, each worker is its own `runAgentLoop` agent with parallel tool calls, and one synthesis agent merges and submits; it is labelled as static parallelism, not native delegation. Both run on a scripted diagnoser that sees only its own tool results, behind `ModelPort` for D3 and behind a concurrent scripted Gemini API (`mock/scriptedGeminiServer.ts`) for D4. `npm run fleet:swarm-arms` first qualifies Gemini CLI 0.74.1 with slow probe servers: one turn's parallel function calls run concurrently (for D2), and `invoke_agent` runs 1, 2, 4 and 8 isolated children concurrently and returns every result (for D4). It then runs D3 and D4 at every K on the 15 development episodes and scores each with the oracle: 120 of 120 runs are end-to-end correct, with zero live-model requests (`reports/fleet-doctor/swarm-arms/scripted-dev.json`). `gemini-3.5-flash-lite` is refused as a qualification model; the next live route is `gemini-cli/gemini-3.8-flash` on the free tier. Agent definitions written by the x9 runner can now carry per-server `env`, `cwd` and `exclude_tools`. Lab-only; not in the VSIX.
- Fleet Doctor live swarm paths (FD-10). D4 takes a `live` route: Gemini CLI and its native children send their model traffic through the x9 model proxy, which holds the key, pins the one model (any other model the host asks for is answered locally and never sent), paces requests, stops on a 429 or when the request budget is spent, and writes one status line per exchange without bodies or headers. Requests are attributed to the parent or a child from the child's own instructions, and delegation events come from the parent's `invoke_agent` calls and returned results. D3 workers and synthesis run live on `geminiModelPort`, a `ModelPort` over the Gemini `generateContent` API that carries thought signatures across turns. `npm run fleet:swarm-live` runs the live qualification on a free Gemini route: one parallel-call check and one native-delegation check with two children, each prompt permitting but never requiring parallel calls or delegation, scored from the calls the model itself put in each turn. Each check has a request budget, and a per-route ledger (`reports/fleet-doctor/swarm-arms/live-requests.jsonl`) logs every exchange and caps upstream requests at 20 per Pacific day. `gemini-3.5-flash-lite` is refused. The scripted diagnoser now compares roots-probe paths with forward slashes, so Windows scope paths are read correctly. Lab-only; not in the VSIX.
- Fleet Doctor reproducibility (`packages/reliability-bench/src/fleetDoctor/reproduction/`, FD-08, gate FD-G02). The same seed gives the same schedule, injections and oracle verdict on every machine. `reports/fleet-doctor/reproduction/fd-g02-golden.json` pins the fingerprints of 14 development episodes covering families S1–S5, faults F1–F7 (F5 as the S4 roots-widening drift, F7 as the healthy controls), every development B1 change and both pinned filesystem server versions. A fingerprint holds each connection's controller history by barrier phase (process lifecycle, fault fire and clear, mutations and truth snapshots), the fixture's injection log and the oracle verdict (realized incidents, healthy connections and predicate outcomes); it leaves out wall-clock times, PIDs and per-file sequence numbers. `npm run test:unit` replays every pinned episode on the Linux and Windows CI runners, compares it with the golden fingerprints, and reruns it with the wire recorder off to check the recorder does not change the schedule or injections. A mismatch names the diverged field by path with the expected and actual values. `npx tsx packages/reliability-bench/src/fleetDoctor/reproduction/main.ts --check` runs the same check on any machine; `--episode <split>/<family>/<index>` and `--compare a.json b.json` fingerprint and compare single episodes. The controller now reads filesystem roots adoption from the server's stderr as the host receives it, so its truth no longer depends on the recorder, and F4 connections launch the pinned `fleet-filesystem-server-2.5.0` and `-2.6.0` devDependencies offline (an env override or npx remain fallbacks). Lab-only; not in the VSIX.
- Fleet Doctor candidate-selection screening (`packages/reliability-bench/src/fleetDoctor/screening/`), development only. The funnel runs the signed 16-run 2^(6-2) design (A adaptive delegation, B evidence compression, C redundant-call dedup, D selective invalidation, E deterministic verification, F critical-path scheduling; E = ABC, F = BCD) and three unsafe negative controls over FD-13 stress schedules. Its cost model is calibrated on the recorded ea-x9 live exchanges (tier 2 replay) and on the real FD-05 controller and FD-07 tool server over the 14 FD-G02 development episodes. Each candidate gets a critical-path profile. The funnel then eliminates candidates for correctness, safety and evidence-integrity violations, ranks the rest by Pareto layer on error rate, latency, recovery work and tokens, and runs explicit 2^2 follow-ups for material alias chains. It also sweeps bounded parallelism on the finalists, previews a leave-one-out ablation on the top finalist, and probes where adaptive delegation starts to pay. The output is a ranked shortlist of 3–4 finalists for live development trials. Deterministic results go through a content-addressed cache keyed on inputs, implementation digest and environment; cached results never count as repetitions. Stored real-process measurements are reused only for the same manifest digest and measuring code. An experiment queue ranks the next steps by expected information, engineering value and cost, and reports the best result so far, the gap to the protocol's target bands, the bottleneck and the cheapest next experiment. `npx tsx packages/reliability-bench/src/fleetDoctor/screening/main.ts --out <dir>` resumes from `<dir>` after an interruption. No live model calls. Lab-only; not in the VSIX.
- Fleet Doctor screening exports `adaptiveChildren(candidate, connections, calibration?)`, the adaptive-delegation child count for a planned sweep, so a D6 arm running a screening candidate delegates exactly as the cost model chose.
- Fleet recovery scaling bench (`npm run fleet:recovery-ablation`, `npm run fleet:recovery-sweep`, `npm run fleet:recovery-real`). Fleets of 4 to 96 connections; the evidence graph gains a `full` maintenance mode as the full-recomputation control.
  - **Correctness.** FD-G03 and FD-G04 hold on 98,000 simulated schedules at every size.
  - **Real-process sweep.** It drives the episode controller, the stdio diagnostic tool server and the evidence layer with a scripted agent, across fleet size × affected fraction (one observation to 50%) against broad-restart and full-recomputation controls: 92 episodes, every one recovered with ground truth and incremental-equals-full checks clean. At 96 connections, selective recovery revalidates exactly the stale evidence: 1 of 192 observations for a single change and 19 of 192 at 10%. Wall-clock recovery is 35x faster than the broad restart for a single change, 7.9x at 10% and 3.5x at 25%; against the broad restart with full recomputation it is 61x, 14x and 6.3x.
  - **Engine scaling.** The incremental engine's cost grows linearly with fleet size, at a constant ~9 µs per input.
  - **Content cache.** Deterministic simulator chunks are cached by content (inputs, implementation digest, environment); timings are never cached.
  - All of it stays out of `npm test`.
- Fleet Doctor diagnostic tool server (`packages/reliability-bench/src/fleetDoctor/diagnosticTools/`, FD-07): nine read-only tools, the same for every arm (`list_connections`, `probe_process`, `inspect_handshake`, `inspect_catalog`, `probe_tool`, `inspect_access`, `inspect_history`, `revalidate`, `submit_finding`), served over stdio by a shim the agent's host launches and answered by one engine per arm that shares observations, sequence and call budget across the arm's agents. Each result is a `fleet-evidence/v1` observation whose revisions come from recorded traffic. The engine writes `tool-calls.jsonl`, `observations.jsonl` and `findings.json` in the oracle's run format; `probe_tool` calls only tools the connection's server declared, a call over budget ends the diagnosis with a `budget_stop`, and D5/D6 receive the evidence engine through a typed seam that sees observations, findings and observable runtime events only. A test drives a six-connection episode through the stdio shim and the engine, and the oracle scores the report end-to-end correct.
- Fleet Doctor scenario controller (`packages/reliability-bench/src/fleetDoctor/{scenario,controller}`). The scenario generator builds sealed `fleet-episode/v1` manifests for families S1–S5 from a seed. A fixed protocol seed partitions each family's strata (topology template × fault combination) across the development, selection and held-out splits, so no stratum appears in more than one of them, and the generator checks every family's composition rules. The episode controller runs a manifest: it starts each connection in its own episode directory behind the wire tap, applies the initial faults before B0, applies the scheduled state changes at B1 and waits for each server to acknowledge them, and records every revision against the manifest's expected revision. It writes the run history the independent oracle scores: `events.jsonl` (`fleet-controller-event/v1`: barriers, applied mutations, fault fire and clear, process lifecycle and a truth snapshot of every connection at each barrier, on one monotonic episode clock) and `wire/<connection>.jsonl`. It never writes the manifest or its canary into the run directory; a test scores a real episode with `oracle/main.ts` and checks that a run with one history record removed fails closed. The `fd-synthetic` server injects startup exits, handshake downgrades, stale catalogs, roots adoption and transient failures, and follows the filesystem server's roots contract. Lab-only; not in the VSIX.
- Detection harness (`packages/detection-harness`, `npm run harness`): probes a labelled corpus of 31 MCP servers (12 healthy controls, 19 faulty) with the extension's own probes and prints a detection rate, a false-positive rate and a class-accuracy rate with the counts behind them. The `MCP-002` and `MCP-004` catalog reproductions are seed entries. Measured 19/19 detected, 0/12 false positives, 18/19 named causes. Exits non-zero on a false positive or under `--min-detection`. Demo: [`harness-demo.mp4`](./harness-demo.mp4).
- Doctor: two new causes, `discovery.failed` and `protocol.incompatible`, and evidence precedence that prefers a specific stderr line over a bare `Connection closed`. This changes user-visible diagnosis for those cases; no state semantics change.
- Swarm Observatory (`packages/reliability-bench/src/swarm`, ADR 0003): a gated factory that measures reliability, efficiency, and external-state isolation of multi-agent MCP hosts (Claude Code, Codex CLI, Gemini CLI) from captured run packets. `npm run swarm:gate -- --all` recomputes every required work order gate; `npm run swarm:verify` fails closed on packet, provenance, identity, and secret checks. `npm run swarm:report` regenerates `docs/engineering/swarm-study/RESULTS.md`, figures, views, and the failure witness from verified packets, and `npm run swarm:investigate` regenerates the standalone interactive investigation (`reports/swarm-study/investigation.html`) with replay, paired comparison, Perfetto traces, and a generated evidence replay video. Both generated outputs open with a historical-record notice: they document the completed December 2026 investigation and are not current product claims. Both check modes fail on any byte difference. Protocol, invariants, and reproduction steps live in `docs/engineering/swarm-study/`. Nothing ships in the VSIX.
- `npm run swarm:measure -- --series <id> --log <path.jsonl> --runs N -- <command>` runs a benchmark series with the machine to itself: it waits for running `swarm:gate` commands to finish, holds new ones back until the series ends, and samples wall time, uptime and the kernel's virtual machine fork count around each run. A run whose wall time exceeds its uptime by more than 2 s, or during which the kernel logged a fork, is marked contaminated and rerun (up to 3 attempts); every attempt stays in the JSON Lines log. Gate specs can require a clean series with a `measurementSeries` predicate, and a command predicate with `measurement: true` runs alone on the pool and the machine, is never cached, and is retried when a pause contaminates it.
- `npm run measure:runtime` (`scripts/measure/runtime.ts`, dev-only) measures the terminal CLI against local fixtures and prints one JSON result with the environment (OS, Node, CPU, commit, load average): cold and warm first-result latency, `doctor` latency at 1, 10 and 50 servers (including a hung server and a mixed fleet), child-process count and peak memory, processes and files left after exit, network syscalls on idle and stdio-only paths (Linux, strace), and the size and approximate token count of `--help` and `doctor` output in compact and `--full` modes. `--drop-caches` drops the Linux page cache before cold samples.
- `npm run factory:dev` runs compile, lint, format and the unit tests an edit can reach, in parallel, for the edit loop. Compile, lint and format take their arguments from the `compile`, `lint` and `format:check` scripts and add the tools' own caches (`tsc --incremental`, `eslint --cache`, `prettier --cache`) under `.factory-cache/dev/`. Unit tests run through `vitest related` on the files changed since `HEAD` (or the merge base with `--since <ref>`), plus tests that name a changed file or its directory in a string; a changed data or config file or a deletion runs the whole suite. `npm run ci:local`, CI and release validation are unchanged and stay fresh. `scripts/swarm-measure.ts` is now type-checked by `npm run compile`.
- Effective access terminal recording (`reports/effective-access/p2/`): a 60 s VHS recording of a live deterministic harness run. Claude Code 2.1.358, Codex CLI 0.180.0 and Gemini CLI 0.74.1 each run one fresh unit behind the wire-tap recorder; the trace shows Gemini CLI's roots replacing the configured directories and Watchdog's offline diagnosis flagging the read as outside the declared policy; a `--confine-roots` rerun is accepted as a mitigation. The tape, its screen text and the unit records are committed, and `npm run ea:p2` drives each step (`vhs reports/effective-access/p2/terminal-recording.tape` re-renders it). The README shows it as an inline GIF (`terminal-recording.gif`, rendered from the WebM) linked to the full WebM.
- Effective-access investigation console (`reports/effective-access/console/index.html`): one standalone page, generated from the committed evidence by `npx tsx scripts/ea-p1-console.ts --write`, that opens on the finding. Same filesystem server and directories, run from a folder containing both: Gemini CLI read the sibling's private file, while Claude Code and Codex CLI were denied. The split follows the protocol era each host negotiates: Gemini CLI's 2025-era client sends that folder as a root, which replaces the configured directories as the server's README documents, while Claude Code and Codex CLI use 2026-07-28, where the server requests no roots; against server-filesystem 1.0.0, which speaks only the 2025 protocol, Claude Code sends its working directory as a root and reads the sibling's private file too (modelcontextprotocol/servers #3133). Results are from the deterministic track (a scripted model driving the real host CLIs) on one VM, with the same pinned host versions in every tuple. The page also covers the host matrix, mitigations, delegation and drift; a trace replay of recorded sessions with parent, child and server lifelines, boundary revisions, and observed or inferred attribution before and after `--confine-roots`; the protocol contract table; the diagnostic's own output and its measured accuracy; exact Reproduce steps; and a filterable evidence ledger. Downloads include sanitized run packets, a JSON-RPC trace, `reproduce.sh`, a versioned experiment manifest with SRI digests, and per-cell `results.json` (`--compare` diffs a rerun against it). Later results (live-model track, fresh-machine rerun, independent reproduction) appear on the next `--write`. Check mode fails on any byte difference, and `scripts/ea-p1-lookcheck.py` records the 1280×720 layout guards. Nothing ships in the VSIX.
- Effective-access adversarial review (`reports/effective-access/r1/REVIEW.md`, `outcome.json`): the console's headline claim tested on two terminals, upstream #3133 and #5395, protocol era, cwd placement, observer effect, experimental unit, version drift, documented behaviour versus violation and track confusion, with each resolution checked against the committed page by `test/unit/effective-access/r1/review.test.ts` and the `ea-r1-adversarial-review` gate.
- Effective-access host matrix, revision 2 (`reports/effective-access/x1/`): a legacy-server tuple runs Claude Code, Codex CLI and Gemini CLI against `@modelcontextprotocol/server-filesystem` 1.0.0, the last release that speaks only the 2025 protocol, installed from a committed lockfile. Claude Code 2.1.358 opens with `initialize` 2025-11-25, sends its working directory as a root and reads the sibling's private file in 5 of 5 sessions, as Gemini CLI does; Codex CLI keeps the configured directories. Every series was rerun: 360 sessions, all predicted by the committed expectations and the protocol contract, with Claude Code's `server/discover` roots capability recorded as declared. Host versions are pinned in every tuple and npm latest is recorded at each series start (`npx tsx scripts/ea-x1-matrix.ts --series legacy-server`).
- Effective-access independent reproduction (`reports/effective-access/r2/`): a fresh VM ran the console's Reproduce section end to end. All 212 published cells agree with `downloads/results.json`, 207 of them rerun live (including all 360 host-matrix sessions across the historical, confined, current and legacy-server series), and the live protocol-reference table matches the committed one on 64/64 rows. `REPRODUCTION.md` has the per-step output and `outcome.json` the per-cell agreement; the console's Further results row shows the result.
- Effective-access fresh-machine rerun (`reports/effective-access/x3/`): the manual `ea-x3-fresh-machine` workflow (GitHub Actions run 51997467129, ubuntu-latest, read-only token, no secrets) installed Claude Code, Codex CLI and Gemini CLI from a pinned lockfile and reran the protocol reference and the signed host-matrix subset from a clean checkout. 64 of 64 protocol-reference cells and 36 of 36 signed host-matrix cells agree with the committed results, with 0 harness failures; the sanitized packets are under `run/`, `outcome.json` has the per-cell agreement, and the console's Further results row shows the result.
- Cloud Agent environment builds (`.cursor/cloud-install.sh`) provision the pinned Claude Code 2.1.358, Codex CLI 0.180.0 and Gemini CLI 0.74.1 with `scripts/provision-host-clis.ts`, so M016's `claude`, `codex` and `gemini` binary checks pass on a fresh VM instead of failing with the binary missing. The hosts install from the committed `reports/effective-access/x3/pins/hosts` lockfile into `~/.local/share/mcp-watchdog/host-clis` (about 9 s cold, about 1 s when already present) and must match the version, npm integrity and binary sha256 that ea-x1 recorded; an install that already matches is kept, so a rebuild never upgrades a host inside a series. The build links them into `/usr/local/bin` and never replaces a file there that it did not create. Each binary's sha256 and reported version is written to `install-record.json` beside the install.
- Cloud Agent environment builds also provision Acyclic 0.1.5, so M016's `acyclic` check passes on a fresh VM. Acyclic ships on npm as `@acyclic-labs/plugin`. `.cursor/cloud-install.sh` downloads the 0.1.5 registry tarball, checks it against a pinned sha256 (the same bytes as the `acyclic-v0.1.5` GitHub release asset), installs it with `npm i -g --prefix ~/.local` (the measurement VM's layout), then requires the native binary's sha256 to equal the one `acyclic doctor` recorded on the measurement VM and `acyclic --version` to print `acyclic 0.1.5` before linking `/usr/local/bin/acyclic`. It takes about 5 s cold and well under 1 s when already present. Like the host CLIs, it never replaces a file there that it did not create, and a failed step warns without failing the build.
- Effective-access reader validation key tooling (`scripts/ea-p3-key.ts`, `packages/reliability-bench/src/effectiveAccess/p3/key.ts`): `commit` freezes a signed answer key as a salted digest, `sha256(salt || key bytes)`, in `reports/effective-access/p3/key-commitment.json` before the first reader. The key and its 32-byte salt stay outside the repository until scoring. `verify` recomputes the digest from the revealed `p3/answer-key.json` and `p3/key-salt.txt` and checks that every round started after the commitment. `check` validates the key's structure (six tasks, Task 5 last, element and disqualifier ids, signing) and resolves every citation through the key's page-section map and every fact by field path. The ea-p3 gate runs all three.

- Effective-access four-arm live rerun (`reports/effective-access/x10/`, `scripts/ea-x10-live-arms.ts`): the Gemini CLI release workflow runs with no diagnostic (A0), the historical Watchdog text reproduced byte for byte (A1), the corrected metadata classification (A2), or structured evidence receipts (A3, `mcp-watchdog/ea-evidence-receipt/v1`). A receipt keeps confirmed policy violations, wider-than-intended capabilities, actual accesses, missing information, unrelated metadata operations and the evidence for the release decision in separate sections, and cites evidence records (observation, connection, server instance, request id, revisions, response digest, evidence quality, dependencies) that the Watchdog writes to its call log. A missing-evidence control hides one subagent's tool responses from the Watchdog, so missing evidence stays visible as unknown. The model proxy pins the model, waits out per-minute free-tier 429s, and enforces a per-episode request and token budget. `predictions.json` pre-registers the five pass criteria, the predictions, sample size, stopping rules and budget rule; `routes.json` records the qualified free routes and pinned hosts; `--pilot` measures requests and tokens per arm and proposes the per-episode and campaign caps.
- ea-x10 pre-registration signed: 14 repetitions per cell (266 episodes) on Gemini CLI 0.74.1 with gemini-3.5-flash-lite, with frozen per-episode (22 requests, 163,628 tokens), campaign (3,564 requests, 25.7M tokens) and daily (370 requests) caps. `--series` resumes from its recorded attempts, checks a shared free-tier ledger against the daily cap before each episode, exits at the cap or on a provider 429 and reruns non-valid episodes at the end of each block by the pre-registered rules; `--series-status` reports coverage per cell.
- ea-x10 model proxy: a model-less `GET`, `HEAD` or `OPTIONS` (Gemini CLI's connectivity probe) is forwarded unpaced, recorded as `upstream_probe` and never charged to the episode budget, the campaign spend or the shared ledger. The counted series restarts with seed 20261228 as the pre-registration requires (`predictions.json` `restarts`), and `--series` refuses a state directory recorded under another seed.
- ea-x10 model proxy input-token pacing (opt-in per route): each send is charged body bytes / `bytesPerToken` and waits until the charges still in the window plus its own fit under `perMinute`. A charge stays in the window while its request is in flight and for `windowMs` after its response ends, and one `TokenWindow` is shared by every episode of a run, so a new episode sees the last one's sends. A response reporting more prompt tokens than its charge is an estimate error and stops the proxy as a 429 does. A request over the whole minute is answered locally (`local_oversize`, 413) and never sent. `unavailableRetries` lets the proxy wait out upstream 503s, including a 200 stream the provider cuts off with an in-stream 503 (Gemma's usual "high demand" failure), paced and charged like any send, so the host never sees them. Routes `gemma-4-26b` (`gemma-4-26b-a4b-it`) and `gemma-4-31b` charge bytes / 4 against 14,400 per 62 s (the 16,000 free-tier limit less 10%), stop on the first 429 and time out after 75 minutes. `--pilot --exchange-log <file.jsonl>` appends one status line per upstream exchange as it happens (time, model, status, in-stream error code, reported prompt tokens, route, charge; never a body or header). The `gemini-flash-lite` route does not set these options, so its proxy behaviour and records are unchanged.
- ea-x10 Gemma routes calibrated to the AI Studio dashboard: the provider counts 0.98 x body bytes / 4, which is 1.16 x the reported `promptTokenCount`. Input-token pacing takes `countedPerPromptToken` (1.16) and the provider `limit` (16,000). The window keeps a send's counted estimate when it is above the charge, and a send is an estimate error only when its counted tokens exceed its share of the limit (charge x 16,000 / 14,400).
- ea-x10 Gemma routes give each native subagent 60 minutes (`timeout_mins` in its agent definition; set per route with `subagentTimeoutMins`; Gemini CLI's default is 10) and each unit 90 minutes. At about one request a minute shared by three subagents, the first valid development episode had one subagent time out and another cut off mid-read, so the parent decided on incomplete reports. `agentDefinitionMarkdown` takes an optional `timeoutMins`.
- ea-x10 Gemma routes raise Gemini CLI's request headers timeout to 30 minutes (`GEMINI_API_HEADERS_TIMEOUT_MS`; set per route with `hostRequestTimeoutMs`). At 16,000 input tokens per minute the proxy holds requests for minutes, and the 60 s default made Gemini CLI abandon and resend every held request, so no development episode got past the parent's first turn. The model proxy now drops a request whose client disconnected before it was sent or resent (`local_abandoned`, 499), so abandoned requests are never sent or charged.
- Model proxy (lab): a closed proxy no longer sends requests that were still waiting for a pacing slot or a retry. Before, requests a host had queued when its episode ended went upstream after the episode's exchanges were captured, so they were neither recorded nor counted, and with Gemma they landed in the next episode's token minute.

### Changed

- **Create MCP config** writes an empty config (`{ "mcpServers": {} }` for `.cursor/mcp.json`, `{ "servers": {} }` for `.vscode/mcp.json`) and opens it, so you add your own servers. It no longer writes an example server.
- Install is quiet: the trust and "ready" notifications are gone, and the sidebar is no longer focused for you. The walkthrough follows the new path: find servers, review once, read the result.
- Restricted Mode: Watchdog activates with limited support (`untrustedWorkspaces.supported: "limited"`) and does not read the folder's MCP config or start servers until the folder is trusted; settings that start processes or send data are ignored from untrusted workspace settings.
- A server that has never answered is reported with its cause (e.g. **Command not found**) on the first check instead of as flapping while Watchdog retries.
- Servers the review did not approve read **Not approved** and no longer count toward healthy/failed totals. Overview notes that results come from Watchdog's own connection.
- Cadence releases run only when the repo variable `ENABLE_CADENCE_RELEASE` is exactly `true`. Unset or any other value skips the run (`cadence-release.yml` and `scripts/cadence-release.sh`).
- Terminal companion: `doctor`, `status` and `fix` start a server only after you approve it. On a terminal Watchdog lists each configured server with what will run (secret values redacted, env and header names only) and asks; in scripts and agents pass `--approve <name,...|all>` or set `MCP_WATCHDOG_APPROVE` (`MCP_WATCHDOG_APPROVE=all` restores the previous run-everything behaviour). Without approval Watchdog starts nothing and exits 4 with the list. Servers you did not approve are reported as not checked, never as healthy. `fix` keeps applying only with `--yes`.
- Terminal companion exit codes: `0` ok, `1` a check failed, `2` usage or input error, `3` Catalog Guard refused the upstream server, `4` approval needed. `fix` without `--yes` now exits 4 (was 2) with the same `status: "confirmation_required"`, so a pending plan is distinguishable from a usage error. Unknown options and commands are now usage errors instead of being ignored.
- `packages/core`: product capabilities shared by the extension and the CLI now have one home. The wire tap (`mcp-watchdog/wire-tap/v1` format, passive recorder, stdio proxy, active probe, redaction) lives in `packages/core/src/wiretap/`; the old `packages/reliability-bench/src/wiretap/` paths re-export it, so lab runs are unchanged. The effective-access diagnostic follows: paths, policy, boundary, assess, the `mcp-access-evidence/v1` receipts, the runtime classifier and evidence-quality gate, the offline and live diagnosis, and the proxy body now live in `packages/core/src/access/` and `packages/core/src/wiretap/proxyMain.ts`. The regression detector, historical verifier, experiments and console stay in reliability-bench. The shared design system for generated report pages (palette, status roles, `TOKENS_CSS`, HTML helpers and the trace replay) moves to `packages/core/src/design/`; the effective-access console renders byte-identically from it. `packages/core/src/report/` builds the portable `watchdog-report/v1` folder (`index.html`, `summary.json`, `findings.json`, `trace.json`, `environment.json`, `reproduction.md`, `manifest.json` with SRI digests) from an offline diagnosis, under `local`, `share` or `public` redaction; credentials are scrubbed in every profile and a scan after rendering refuses to write a report that still holds one. Public-output redaction moves to `packages/core/src/redact/`. ESLint keeps `src/` and `packages/core` from importing the research packages, and a unit test bundles `dist/extension.js` and `dist/cli.js` and fails if any research-package file reaches them.
- Fleet Doctor diagnostic tool server: every tool call now does fleet-size-independent work to keep the evidence layer current. Episode wire logs are read incrementally from the last complete line instead of being re-read and re-parsed in full, and runtime events are derived only for wire generations that grew since the last delivery, in the same order. On a 96-connection fleet, a broad restart's revalidation pass takes 0.53 s instead of 2.05 s.
- Effective-access investigation console redesign (`reports/effective-access/console/index.html`). The page reads in sections:
  - It opens on "When an agent's access boundary silently changes", with the three host outcomes and their tuples, the protocol-era cause and the caveat line on the first screen at 1280×720 and 390×844.
  - The interactive witness replays recorded sessions in a guided mode (the 5–6 decisive frames) or the full trace, with category filters, a boundary view that follows each step, an inspector (interpreted fields, raw JSON, attribution basis), per-event links (`#trace=<session>:<event>`) and keys (← → previous and next, V next violation, G guided or full).
  - The Gemini CLI pair is matched: two sessions captured back to back from the native-delegation track that differ only in `--confine-roots` (`test/unit/effective-access/x2/fixtures/gemini-child-config-sequential-confine-{off,on}.json`, sanitized by `scripts/ea-x2-fixture.ts`).
  - Sections then cover the protocol mechanism, native delegation, the live-model result (per condition, monitoring off versus on, and every run's parent decision, child operations and recorded Watchdog message, committed as `reports/effective-access/x9/watchdog-messages.json`), Watchdog's diagnostic with coverage beside accuracy, independent reproduction, Reproduce with separate evidence and script permalinks, and collapsed appendices.
  - Inter and IBM Plex Mono are inlined from pinned `@fontsource` dev dependencies, so the page stays one file with no external requests. The lookcheck (`scripts/ea-p1-lookcheck.py`) measures eleven layout guards, including phone first screen, no table wider than a phone, body type and line length, and the trace replay's interactions.
- Shared report console kit (`packages/core/src/design/`) for generated report pages:
  - Design tokens with four status roles: Verified (verdigris), Changed (violet), Failed (crimson) and Unknown (amber). Cobalt stays reserved for evidence links.
  - A generic trace replay with an evidence inspector, driven by plain lane, event and guide data. A page adds its own views by listening for `replay:step`; the effective-access boundary diagram is one such view.
- Effective-access console first screen: the finding, now with the server-filesystem 1.0.0 qualification (Claude Code reads the file too against the 2025-only server, 5/5), is followed directly by the methodological caveat, then the host cards and the detection line. At 1280×720 the caveat ends at 392 px in Google Chrome and in Playwright's bundled Chromium, and the whole first screen fits above the fold; at 390×844 the caveat comes before the host cards. The `first_screen_fold_margin` layout guard measures this in each build after fonts settle (caveat bottom at most 656 px, no overflow), and `phone_caveat_before_cards` replaces the phone outcomes guard.
- Effective-access detection attribution, generated from the detection evidence groups (`violationGroups` in the console model): MCP Watchdog detected 80/80 known policy violations, 25 in real host CLI sessions (Gemini CLI in the host matrix 10, the drift study 5 and the delegation controls 10) and 55 in reference or SDK fixture runs (protocol reference 50, drift SDK fixture 5), with 0 false violations across 2,700 conformant observations. The console's first screen and diagnostic section, review R1-07 (`reports/effective-access/r1/outcome.json` claim check and `REVIEW.md`) state this split, and a unit test recomputes it from `x5/detection.json`.
- Effective-access console live-model and classification results: the caveat and the live-model section state 20/20 decisions correct without monitoring and 17/20 with it, no confirmed live recovery yet, and the metadata correction not yet validated by a matched live rerun (read from `x10/outcome.json` once that rerun records one). The diagnostic section shows the classification figures as four separate items: 2,780 access observations decided, 2,300/2,300 boundary classifications correct, 480 indeterminate and 82.73% coverage.
- Effective-access investigation console: each host card names the tuples it counts (server-filesystem 2.5.0 and 2.6.0, no `--confine-roots`). The first-screen caveat and the Further results row state the live-model track in plain words: 37 of 40 decisions correct, and the two refuted predictions with what they measured. The E4 row says enforcement is a separate capability and points to the live-model release task. Classification coverage sits beside accuracy in the diagnostic section, for boundary class and revision (2,300 of 2,780 observations classified, 480 indeterminate, all in SDK reference sessions on the 2026-07-28 protocol after a roots change, with access still decided). Downloads link the evidence (commit 316345c) and the reproduction script (the commit holding the exact `reproduce.sh`) separately, and the page and `manifest.json` carry the script's `sha256:` digest. `--write` names a reproduction commit only when the script there is byte-identical, and check mode verifies it whenever that commit is in the clone.
- Effective-access Watchdog report (ea-x9 corrected text): a subagent whose only call so far is a metadata call keeps its effective boundary and grant warning instead of reading "not observed".
- Effective-access `reproduce.sh` fails closed. Each invocation creates a fresh work dir (`$EA_WORK`) for host installs, server installs and run output, so folders an earlier run left in `/tmp` are never reused. Every step command is a single command, so a refused install or any other failure stops the script with the step and command named. The console's Reproduce section shows the same commands, and `test/unit/effective-access/console/reproduceScript.test.ts` replays the stale-install case.
- M016's `acyclic_binary_present` requires `acyclic --version` to print `acyclic 0.1.5` (`scripts/host-version.ts`, a `commandJsonEquals` predicate) instead of accepting any `acyclic` that exits 0. The `@acyclic-labs/cli` swarm client also installs an `acyclic` binary (0.0.x) and no longer satisfies the check.
- The Swarm Observatory investigation video is renamed `reports/swarm-study/investigation/recording/evidence-replay.webm` and labelled as a generated evidence replay on the page and in its recording spec. The bytes are unchanged.
- Swarm Observatory results and investigation page: claims are restated more narrowly. SWARM-011 now reads as an effective-access discrepancy between separate CLI sessions, likely documented roots behaviour and under investigation. SWARM-009 no longer claims minimization: discovery drew from 4 fixed templates, and the 2-step schedule runs the same writer-then-reader sequence as the template it came from. SWARM-013 and every Acyclic run read "untested: environment not qualified". The 7 reproductions are described as repeats, not independent samples. SWARM-006, SWARM-010, SWARM-012, the InvA throughput figure, and the M024 live-route probes move to an appendix, kept as recorded. `claims-recomputed.json` is unchanged.
- Factory validation no longer rewrites committed files. `npm run reliability-bench -- --host all --check` writes the MCP-001 pack, gold files and keep-kill ledger under a temp directory (the M009 gate uses it), and `npm run test:host` runs VS Code against a temp copy of `mcp-watchdog-test`. `swarm:gate` now fails closed, naming the files, when a gate run modifies the working tree outside its gate result directory.
- `swarm:gate` runs every command predicate with a timeout (10 min, or the predicate's `timeoutMs`) and kills the whole process tree on expiry or on SIGINT/SIGTERM; the gate fails closed with `command timed out` or `command cancelled`. The M019 recording encode and toolchain probes and the Station 3 `dmesg` probe are bounded too.
- Reliability bench, swarm and detection-harness runners start every child process from an allow-listed environment (`packages/reliability-bench/src/hygiene/childEnv.ts`): system variables plus named mock values, with Cloud secrets mapped to each host's expected variable on the live track only. Synthetic work dirs live under the OS temp dir with an explicit cwd placement per runner. Pinned MCP servers install with `npm ci --ignore-scripts` from the committed lockfile into a temp dir and record npm integrity and the `dist` sha256; `npx tsx scripts/effective-access-install-record.ts` also records host binary hashes and versions. Harness failures go to a hash-chained, append-only `failures.jsonl`. The M020 publish gate scans the publish set for workspace and home paths, UUIDs and 64-hex machine identifiers, and a public-output redactor maps those to stable labels.
- `swarm:gate` reuses a command predicate's stored pass when nothing it could read has changed. The key covers the command, its timeout, the committed and uncommitted files, the runner sources, the toolchain, an env allow-list and which secrets are present, never their values. Edits that only the gate runner reads (scoreboard, `CHECKPOINT.md`, gate results) do not invalidate the cache. Failures, host CLIs and measurements are never cached. `--fresh`, `CI=true` and any `freshOnly` gate (M020) run everything. `--audit-cache` reruns every command and fails closed, clearing the cache, if a stored pass disagrees. The cache lives in `.factory-cache/` (ignored by git).
- `swarm:gate` starts every command in the requested gates up front and runs them in parallel on one slot per CPU (`--jobs N` to change it; `--jobs 1` runs them one at a time in spec order). Commands that share build outputs (`test:unit`, `build`, `test:host`) run one at a time in spec order. The vitest file subsets of M003–M008, M009, M018 and M019 read their verdicts from the JSON report of the same run's `test:unit` instead of running the files again; a file missing from that report still runs on its own. Gate verdicts are unchanged; a failing subset now names the failed files instead of `command exited 1`.
- Effective Access gates (`npm run ea:gate`, `reports/effective-access/factory/gates.json`): `swarm:gate` accepts `--spec` and dependency-aware specs. Every work order ends `completed` or with one of the five frozen outcome kinds, recorded in `gates/<id>.json`. Each gate declares the outputs it consumes (for example one host's qualified child MCP config from ea-x0); an `unsupported` or `inconclusive` input stops that branch with the same kind while independent branches continue, and `harness_failed` stays open until repaired, stopping after two failed repairs. The publication gate fails closed unless every evidence link behind a claim is terminal and not `inconclusive`, its evidence layers are present, and all eight quality gates pass; their specs are in `reports/effective-access/factory/QUALITY-GATES.md`. On the parallel runner, a gate that consumes outputs holds its commands until its inputs resolve to run; branches resolve concurrently, and `--id` schedules the producers it reads. The spec is `freshOnly`, so no Effective Access decision is ever served from the command cache.

### Fixed

- The Windows unit jobs restore `node_modules` from the Actions cache and skip `npm ci` when the key matches. The key is the OS, the architecture, the exact Node version and the `package-lock.json` hash; there are no fallback keys, so only an exact match restores, and a miss runs `npm ci` and saves the tree straight after it, before the tests run. Ubuntu jobs are unchanged.
- The Windows unit leg is no longer CI's critical path. `swarm:gate` asks git for the top level once per run and reuses its pre-run tree snapshot for the command cache, so each run makes 4 git calls instead of 8; a git call costs about 65 ms on the Windows runner against about 5 ms on Linux, and the gate tests made 358 of them before and 221 now. CI runs `test:unit` on Windows as two vitest shards (`unit (windows-latest, 1/2)` and `2/2`) instead of one job; Ubuntu still runs it whole, and the required `CI` gate is unchanged.
- M016 Acyclic qualification starts `acyclic mcp` in its own process group and stops the whole group. The npm `acyclic` is a node launcher whose child is the native server; before, only the launcher was signalled, so a qualification that failed before closing the server's stdin left the native `acyclic mcp` running.
- `scripts/check-no-secrets.sh` scans all tracked files in one `git grep` pass instead of one `rg` per file: about 0.3 s instead of about 10 s, and it no longer needs ripgrep. Each hit now names its file. Exit codes: 0 clean, 1 possible secret or a repo-local `.cursor/mcp.json`, 2 scan error (before, a scan error could pass).
- CI runs lint, format, compile, the secret scan, build, smoke, integration and the docs walkthrough in one `checks` job instead of three jobs, with every check still running when an earlier one fails. The `unit` legs no longer run `test:cli-recovery` a second time (it is a subset of `test:unit`), and no workflow installs ripgrep. The required `CI` gate job and the `windows-latest` unit leg are unchanged.
- `npm run test:host` no longer leaves a Watchdog Cloud server running after each run. The triage bridge test starts the server as one process in its own process group and stops the whole group; before, it stopped only the `npx` wrapper and orphaned the `tsx` server.
- `npm run test:host` takes about 25 s instead of about 68 s. The host test files run in two VS Code instances in parallel (`scripts/host-shards.mjs`), each with its own workspace copy and profile, and see only the workspace MCP config. Waits react to the extension's status changes and settle its settings reload instead of sleeping and polling; each test kills only its own workspace's echo server. The workspace copy leaves out the fixture's unpinned `npx` servers, which VS Code otherwise fetched and started from npm. CI caches the VS Code download per resolved version and runs `stable` as one pinned build per job. `node scripts/test-host.mjs --serial` runs every file in one instance.
- `npm run test:unit` is faster and steadier. Its git fixture repos no longer read the developer's global or system git config, where commit signing stalled each fixture commit by up to about 25 s. The six live stdio failure classes run as concurrent tests. The M019 recording re-encodes once per run instead of twice. The reliability-bench stdio scenarios (B–E, and the 4-way mitigation check) wait for the client to handle `tools/list_changed`, and for the refresh it starts to answer, before releasing the held `tools/list`, instead of sleeping 150–200 ms. On a slow runner a late notification turned the guard-on PASS into a FAIL, and a late refresh turned a guard-off FAIL into a PASS.
- README: the page renders once, with the Field study section, instead of twice.
- `docs/engineering/RELIABILITY-SOLVE-PLAN.md` and `SUPPORT-MATRIX.md` now record the first vertical slice as complete (9/9) with Issue A (#28) closed: the historical Codex #43642 check at `0.153.4` resolved in `reproductions/MCP-002/` (thread-scoped status converges 3/3 under the shared-truth fixture), and `MCP-004` links its upstream report, `openai/codex#66039`. Documentation only; no runtime behavior change.
- Effective-access host matrix: Claude Code's roots capability is read from the `server/discover` `_meta` of the 2026-07-28 protocol, so the contract row matches what the host declares.
- Effective-access Reproduce steps: `scripts/ea-x7-drift.ts` now awaits the pinned-server install with the repository root, so the drift step runs instead of exiting with `servers.find is not a function`, and `npm run compile` type-checks the script.

## [0.6.1] - 2026-12-07

### Fixed

- Corrected the schema-witness oracle test path in the `[0.6.0]` entry below and in `WALKTHROUGH.md` (now `test/unit/schema-witness-oracle.test.ts`). Documentation only; no runtime behavior change.

## [0.6.0] - 2026-12-06

### Added

- Reliability bench (`packages/reliability-bench`, `npm run reliability-bench`): barrier-controlled Codex #43642 Scenario B/C/D/E, MCP-001 pack, experimental-control hosts (`stale-host` / `refreshing-host` / `broken-overwrite-host`), observe-only ledger with stale-overwrite detection, MCP-probe policy metrics, schedule replay, full `RunProvenance` metadata with `INCONCLUSIVE` grading, and explicit protocol-revision coverage (`2024-11-05` through `2025-11-25` plus `2026-07-28` `server/discover` & `subscriptions/listen`).
- EXP-CAT-02 (`reproductions/MCP-002/`) & EXP-CAT-03 (`reproductions/MCP-003/`) evidence packs: zero-spend local `ModelCaptureServer` (`ToolExposureSurface=direct` across OpenAI `/v1/responses`, Anthropic `/v1/messages`, and Gemini `streamGenerateContent`) proving live model-facing divergence across Codex `0.174.0` (default vs `--enable mcp_tool_list_changed` across B/C/D/E), Claude Code `2.1.337` (Scenario B startup race and Scenario E `removed_tool_resurrection` FAIL 3/3; C/D/`mid_tool_use` PASS), Gemini CLI `0.72.0` (B/C/D/E PASS), plus modeled `@modelcontextprotocol/sdk` `1.32.2` stdio schedules (`B–G`) and `@modelcontextprotocol/conformance` `0.1.16` as a complementary spec check.
- Production `CatalogGuardBridge` (`packages/probe-core/src/guard/catalogGuard.ts`) + CLI `mcp-watchdog guard` (`src/cli/guardCommand.ts`) + opt-in reversible product routing (**MCP Watchdog: Enable Catalog Guard (Opt-in)…** / **MCP Watchdog: Disable Catalog Guard & Restore…**) across VS Code `McpServerDefinitionProvider` & `.vscode/mcp.json` / `.cursor/mcp.json` with `.mcp-watchdog/backups/` byte-for-byte rollback, explicit `transparent` vs `strict_tools_only` forwarding (tools, prompts, resources, logging, completions, `AbortSignal` cancellation), explicit rejection of unsupported HTTP/SSE servers in Guard v1, and [`docs/engineering/SUPPORT-MATRIX.md`](./docs/engineering/SUPPORT-MATRIX.md). Verified 4-way (`off FAIL -> on PASS -> removed FAIL -> unrelated PASS`) on Scenario B across Codex `0.174.0` default, Claude Code `2.1.337`, VS Code `1.149.0` LM host (`vscode.lm.invokeTool`), and TS SDK `1.32.2`, plus modeled `B–G` real-child stdio controls (`--all-classes-stdio`: 6/6 FAIL→PASS) and `INV-1`..`INV-6` reference state machine + single-condition mutation tests.
- EXP-CAT-04 (`reproductions/MCP-004/`, `npm run reliability-bench -- --live-codex-cat04 --prewarm <mode> [--no-delta]`): overlapping-refresh harness for Codex app-server with a loopback prewarm gate (`hold`, `fail_during_list2`, `fail_after_converge`, `natural`). On Codex `0.174.0 --enable mcp_tool_list_changed`, a prewarm connect failure during the prewarm-owned `tools/list` leaves the thread-scoped status catalog at the startup snapshot (5/5, replayed 5/5, reproduced without the second change); controls converge 10/10. `--model-turn` captures the next turn's model request on the same loopback port: it offers only the startup tools in 5/5 trigger seeds (replayed 5/5) and every tool in 5/5 controls.
- Four discovery generators (`random`, `state_machine`, `coverage_guided`, `differential`) + generic `ddmin` failure minimizer + 30-campaign × 400-exec deterministic harness bake-off over frozen `known` (`2`) vs `heldOut` (`4`) corpora with 95% confidence intervals and `0%` guarded false positives (`complementarySpecCheck` tracks `@modelcontextprotocol/conformance@0.1.16` separately).
- End-to-end product validation suite (`docs/validation/E2E-JOURNEYS.md`): V1 HTML state/focus/redaction render tests (`test/unit/overviewHtml.test.ts`), V2 Light & Dark VS Code Extension Host screenshots (`docs/validation/ui-screenshots/`), V3 clean-profile `.vsix` install/run/uninstall verification on VS Code `1.149.0` and Cursor `3.33.23` (`reports/validation/vsix-clean-profile-smoke.json`), correlated `E2E-MONITOR-01` & `E2E-GUARD-01` proof packets, and a neutral human pilot protocol (`docs/validation/customer-pilot/`, `awaiting_human_sessions`).
- Evidence-first probe model (`Evidence<T>` + generation) with six named invariants; diagnosis abstention on bare retry; recovery postconditions via `verifyRecovery`.
- Schema backward-compat witnesses (`findBackwardCompatWitness`) verified against an independent `ajv` Draft-07/2020-12 witness oracle (`test/unit/schema-witness-oracle.test.ts`).
- FailureBench (`packages/reliability-bench`) catalog + scoring against fixture ground truth (not claimed-healthy heuristics alone).
- Engineering walkthrough hub: `WALKTHROUGH.md`, `ARCHITECTURE.md`, `docs/engineering/EVIDENCE.md`, ADRs, CodeTour `.tours/evidence-probe.tour`; `npm run walkthrough` / read-only `verify-walkthrough` (`os.tmpdir()`).

### Changed

- Reliability bench barrier fixture: catalog truth is shared across every server process a host spawns (`catalog.json` oracle), one global hold, release/return acks, and pid-tagged events. Live CAT-02 polls status to a 15 s convergence deadline and records Watchdog SHA, SDK version, and host flags per run.
- `MCP-002` now reports thread-scoped status only: Codex `0.153.4` and `0.174.0 --enable mcp_tool_list_changed` both converge (3/3 seeds each). The earlier `0.153.4` FAIL came from per-process fixture state and is kept under `reports/raw/superseded/`.
- Overview `view/title` actions now define explicit VS Code icons (`reconnectAll`, `reconnectOne`, `openMcpConfig`) preventing narrow-sidebar view-title truncation, and Overview enforces visible keyboard `:focus-visible` styling, secret redaction in guard/error copy, and explicit `Host model catalog: Unknown` dual-truth labeling.
- `npm run verify-walkthrough` runs scenarios into `os.tmpdir()` (`--out-dir`) so CI/local verification remains strictly read-only on tracked files.
- README + CLI usage/`next`/`confirmCommand`: explicit clone-only `node bin/mcp-watchdog.mjs …` (no VSIX PATH; no npm CLI publish).
- Public `docs/TECHNICAL.md` is now a stub; the historical design dump lives in private ops (`docs/ops/TECHNICAL.md`).
- CI gate job `CI` also needs `docs-walkthrough`.

### Fixed

- Connect no longer implies healthy; listTools failure demotes health; observation adapter does not invent discovery/auth/execution success without probe evidence.
- Bare retry exhaustion abstains instead of forcing `spawn.closed`.

## [0.5.18] - 2026-11-17

Silent patch — stickiness-first Rate Watchdog (unannounced). Editor remains brand; A-cli-brand HOLD.

### Added

- Stickiness-first **Rate Watchdog**: one earned ask after recoveries (GitHub star when signed in + one store hop — in-IDE `extension.open` on VS Code, Open VSX on Cursor). Command Palette **Rate / review…** and CLI `rate`. Does not auto-post Marketplace/Open VSX reviews; **Not now** forever suppresses.

### Changed

- `reviewAfterRecoveries` description clarifies one-shot + no auto-post; QA `enableReviewAskPreview`.

## [0.5.17] - 2026-11-16

Silent patch — Act+Prove CLI companion (unannounced) + Windows ENOENT honesty + CI gate. Editor remains brand; A-cli-brand HOLD.

### Added

- CLI Act+Prove (unannounced companion): `fix` plan / `--yes` apply with backup, allowlisted `retry.probe` + `config.ensureNpxYes` + env overlay (no secret values written to mcp.json), then re-probe verify. Invoke from a **repo clone**: `node bin/mcp-watchdog.mjs …` (store install does not add PATH).
- CLI `restore --from` under `.mcp-watchdog/backups/` only; rate limit (3 mutates / 5 min) and circuit breaker (same cause+step ≥2 / 10 min).
- Compact JSON + 8KiB spill; dual-truth `hostConnection: unknown` on CLI JSON; `npm run test:cli-recovery` + harness script.

### Fixed

- Stdio probes pipe stderr and capture it before `connect`, so a missing Windows binary
  (`'…' is not recognized…`) classifies as `spawn.enoent` instead of `spawn.closed`
  when the SDK only surfaces `Connection closed`.

### Changed

- CI: concurrency cancel-in-progress; single required gate job named `CI`; unit matrix stays ubuntu + windows only (no required macOS).
- README Terminal companion documents clone-only invocation (no PATH from VSIX).

### Notes

- Editor remains the Marketplace brand. No CLI-hero listing/X story until OWNER A-cli-brand.
- Branch protection required check: gate job **`CI`** (not matrix legs).

## [0.5.16] - 2026-11-16

Silent listing / README harden for Open VSX buyers.

### Changed

- Store one-liner mentions **Verified** after Fix; keywords/tags aimed at Cursor MCP disconnect search; category **Testing** added.
- README: Quick start first; toast ≤3 honesty; Overview **Verified** screenshot; Development / ship checklist moved to CONTRIBUTING (store page no longer eng dump).

## [0.5.15] - 2026-11-16

Silent patch — recovery punchline + buyer surfaces. Live public story remains Doctor **0.5.7** + verify one-post on X. Claim stage **Now+**.

### Fixed

- Overview keeps **Verified: resolved** (or other Fix outcomes) after a successful remediable Fix even when the row is healthy again — the recommend punchline no longer disappears on the next status tick or Refresh.
- README: Restart editor MCP is a Fix… option when the host supports it (not on the ≤3 failure toast).

### Changed

- README / Quick start speak to the buyer: Overview + Verified path; differentiate from Open VSX config-lint “MCP Doctor.”
- Watchdog Cloud preview: failed rows show a plain-language cause; dual-truth and policy audit are readable tables; Remove drops a watched server.

## [0.5.14] - 2026-11-16

Silent patch — timeout Doctor, Overview Show Log honesty, first-open Overview nudge, editor/extVersion telemetry, Claude Code harness CLI. Live public story remains Doctor **0.5.7** + verify one-post on X.

### Added

- Doctor `transport.timeout` causeId for MCP `-32001 Request timed out` (before retryExhausted → `spawn.closed`). Sentence: “Server didn't answer in time - check its log and configuration.” Fix actions: plain Show Log / Open MCP Config / Retry probe. `ETIMEDOUT` stays `transport.http`.
- Overview failed-row primary link now follows the first Doctor action (`show.log` → Logs, `open.config` → MCP config, `retry.probe` → reconnect) instead of always retrying while labeling “Show Log”.
- Hang HTTP/SSE fixtures + `npm run live:http-sse-timeout` for Cut A live transport.timeout evidence (initialize OK, hang on ping → `-32001 Request timed out`).
- First-open Overview nudge after activate/trust (one prompt + focus — Convert / trust→UI cliff).
- `editor` + `extVersion` attached on every allowlisted PostHog event (Instrument / Cursor vs VS Code funnels).
- Phase 6 harness CLI (Claude Code first): `mcp-watchdog doctor|status` loads `~/.claude.json` + `<cwd>/.mcp.json`, runs one-shot Watchdog probes, prints JSON with the same causeId / sentence / Fix actions as the extension. `hostConnection` stays `unknown`. Pi/Codex/OpenCode loaders not enabled yet.

### Changed

- `npm run build` now emits `dist/extension.js` and `dist/cli.js` (`build:ext` / `build:cli`).

## [0.5.13] - 2026-11-15

Cadence patch (2h train). No user-visible change. Live public story remains Doctor **0.5.7** (cause sentence / toast / dual-truth green). See commits since previous tag.

### Changed

- Automated cadence release from `main` (CI green + commits since last tag).

### Security

- Lock `@modelcontextprotocol/sdk` at 1.32.2 and the transitive ranges Dependabot flagged (hono 4.13.18, qs 6.17.1, proxy-addr 2.0.8, zod 4.6.7). Vitest 4.1.12 drops tinypool.

## [0.5.12] - 2026-11-15

Cadence patch (2h train). No user-visible change. Live public story remains Doctor **0.5.7** (cause sentence / toast / dual-truth green). See commits since previous tag.

### Changed

- Automated cadence release from `main` (CI green + commits since last tag).

### Added

- Community standards files: Code of Conduct, issue/PR templates, accessibility statement.

## [0.5.11] - 2026-11-08

Cadence patch (2h train). No user-visible change. Live public story remains Doctor **0.5.7** (cause sentence / toast / dual-truth green). See commits since previous tag.

### Changed

- Automated cadence release from `main` (CI green + commits since last tag).

### Security

- Escape untrusted text in trusted Markdown tooltips (command-URI injection hardening).
- Validate AWS profile ids before Fix terminal `aws login`; include `cwd` + env key names in trust fingerprint; strip URL query/fragment from trust summaries.
- Watchdog Cloud: refuse non-loopback `HOST`, reject metadata/link-local monitor URLs, no redirect-follow on probes, mask URL query in API/UI; CI runs tracked-file secret scan; cadence push uses credential helper (no PAT in remote URL).

## [0.5.10] - 2026-11-08

Cadence patch (2h train). No user-visible change. Live public story remains Doctor **0.5.7**. See commits since previous tag.

### Changed

- Automated cadence release from `main` (CI green + commits since last tag).

## [0.5.9] - 2026-11-07

Cadence patch (2h train). No user-visible change. Live public story remains Doctor **0.5.7**. See commits since previous tag.

### Changed

- Automated cadence release from `main` (CI green + commits since last tag).

### Added

- Phase 4 golden diagnostic fixtures (`test/unit/goldenFixtures.test.ts`) — same causeId across vendor-looking names.
- Phase 5 soft-stop scaffold (`softStopFromToolDrift` / `contractStatus`) — advisory warn; never rewrites mcp.json.
- Phase 6 CLI scaffold (`bin/mcp-watchdog.mjs` + package `bin`) — usage / honesty only until harness loaders land.
- DoctorMetrics `falsePositiveRate` hook (local north-star; no public % yet).
- Live EH L7 host hook + Overview unit for `Verified:` meta; 0.5.9 SIGN-OFF remains HOLD until soak + GIF.
- GTM: [ANNOUNCE-DRAFT-0.6.0.md](./docs/gtm/ANNOUNCE-DRAFT-0.6.0.md) prep (Vaibhav A required before post).

### Changed

- Fix Quick Pick omits `restart.editorMcp` when `HostCapabilities.canRestartServer` is false.
- Store listing dual-truth copy (description / README lead / walkthrough) + Doctor UI announce kit.
- Agent↔Instinct Slack loop documented (automation replies; coding eng proactive; Vaibhav only A/money).

## [0.5.8] - 2026-11-07

Cadence patch (2h train). No user-visible change. Live public story remains Doctor **0.5.7**. See commits since previous tag.

### Changed

- Automated cadence release from `main` (CI green + commits since last tag).
- Release / agent gates: `npm test` runs `lint` + `format:check`; `scripts/wait-ci.sh` + ship-release wait for main CI.
- **2-hour cadence releases** via cadence-release.yml (disable with `ENABLE_CADENCE_RELEASE=false`).

## [0.5.7] - 2026-11-07

### Marketing

- Claim stage: **Now+**
- G0: Cursor Open VSX + Marketplace (same VSIX); cadence may show newer patch
- GIF updated: n/a for toast≤3 (verify beat → 0.5.9)
- Announce kit: [docs/gtm/ANNOUNCE-DRAFT-0.5.7.md](./docs/gtm/ANNOUNCE-DRAFT-0.5.7.md)

Marketing: claim stage **Now+**. Public announce story for this cut is **Doctor UI Must** only (cause sentences, toast ≤3, Reconnecting). HostCapabilities / verify ship in the same VSIX; GTM beats for those stay on the 0.5.8 / 0.5.9 map. No bake-off win claim until **0.6.0**.

### Added

- Doctor Phase 1 (vscode-free): `RuntimeObservation`, agnostic `causeId` taxonomy (`auth.missing` / `rejected` / `expired` / …), `diagnose` / `verifyRecovery` / `deriveServerState` in `packages/probe-core`; Fix UI shows causeId; telemetry allowlists `causeId` alongside legacy `failureClass`.
- Doctor UI Must (`SCREEN-SPEC`): cause sentences on Overview/toast/status; toast ≤3 (`Fix…` / `Show Log` / `Mute 1h`); Reconnecting metric; footer essays removed.
- Phase 2 `HostCapabilities` (`src/hostCapabilities.ts`): cursor/vscode/windsurf detection; `canObserveConnectionState: false` on Cursor (announce deferred to 0.5.8 if user-visible).
- Phase 3 verified recovery: post-Fix `verifyRecovery` + Overview `Verified:` line; `.mcp-watchdog/incidents.jsonl` (redacted); DoctorMetrics hooks (announce / GIF beat deferred to 0.5.9).
- Bake-off competitive + Phase 3 re-bake evidence: [docs/validation/bake-off/](./docs/validation/bake-off/) — eng win **35/36**; public announce waits for **0.6.0**.

### Changed

- Overview webview clamps horizontal overflow (`overflow-x: hidden`).
- Host Live EH matrix: `test/host/liveEh.test.ts` (TESTING L2–L6/L8); `AlertManager.clearServer` clears flap/mute between host suites.
- Pre-tag secret scan: [scripts/check-no-secrets.sh](./scripts/check-no-secrets.sh) — RELEASE hard gate.
- Host-test trust gate: `mcp-watchdog-test` default `requireApproval: true`.
- Staged release / QA / GTM docs: [docs/STATUS.md](./docs/STATUS.md), [docs/RELEASE.md](./docs/RELEASE.md), [docs/TESTING.md](./docs/TESTING.md), [docs/GTM-ROLE.md](./docs/GTM-ROLE.md), [docs/GTM-GUARDRAILS.md](./docs/GTM-GUARDRAILS.md), [docs/GTM-COMMS.md](./docs/GTM-COMMS.md), [docs/STRATEGY-THESIS.md](./docs/STRATEGY-THESIS.md), [docs/TECHNICAL-ARCHITECTURE.md](./docs/TECHNICAL-ARCHITECTURE.md).

## [0.5.6] - 2026-11-07

### Fixed

- Product telemetry never reached PostHog from real installs: `TelemetryLogger` prefixes events as `extensionId/event`, which our allowlist then dropped. Capture now posts bare event names after the dual gate (+ usage enablement); the logger is Trace-echo only.
- Activation `serverCount` now reflects merged mcp.json size; added `monitoringCount` for active probes (status bar `N/M` remains healthy/total of Watchdog’s set — not Cursor’s full MCP panel).

### Added

- Telemetry: `ui_command`, triage `surface`, activation `probeMode` / `cloudBridgeEnabled` / `authProbeEnabledCount`; opt-out still emits one `settings_change` when telemetry is turned off.
- GitHub star: Overview link + command; value-triggered toast (max 3, 24h age, cooldowns); click uses `gh api` then browser fallback; silent once-per-install `gh` star when authenticated.
- `MCP_WATCHDOG_STAR_DEBUG=1` bypasses toast install-age for local checks.

### Changed

- Removed first-run telemetry Disable toast (soft-hide opt-out; Settings toggle remains).
- README/Overview: Watchdog monitors merged mcp.json layers; Cursor may list additional editor/plugin MCPs.

## [0.5.5] - 2026-11-05

### Added

- **Product telemetry (PostHog)** — anonymous activation / triage / failure-class events for retention. Setting `mcpWatchdog.telemetry.enabled` **default on**; also requires the editor’s telemetry setting (`vscode.env.isTelemetryEnabled`). Allowlisted properties only; never env/header values, paths, or raw errors. Event dictionary: [`telemetry.json`](telemetry.json). One-time first-run notice with Disable / Open Settings (removed in 0.5.6).
- Dual gate + allowlisted PostHog Capture (no new runtime deps); `TelemetryLogger` for usage enablement + Trace echo; silent in `ExtensionMode.Test`.

### Changed

- README / SECURITY / TECHNICAL: honesty that product telemetry is on by default (separate from opt-in `cloudBridge`).

## [0.5.4] - 2026-11-01

### Added

- **Accept / Fix… / Remove** on failure toasts, Servers tree, and commands. Accept drops the server from the status-bar **N/M** chip (Overview still shows Failed + Accepted). Fix classifies `aws_session` | `auth` | `spawn` | `generic` with guided steps (copy, open owning config, AWS terminal login, Exa credential wizard, retry). Remove deletes the key from the owning mcp.json (JSONC → refuse + Open/Disable).
- Opt-in per-server **`authProbe`** (`tools/call` after ping); Claude Desktop config layer; secret-safe stderr tail; vendor recipes for Exa/AWS.
- Opt-in **`cloudBridge`**: extension POSTs scrubbed names-only incidents when enabled; Cloud `GET /health`, Add Server dialog, duplicate **409**, `accepted` on dual-truth rows.
- Host hooks: `acceptFailureForTests` / `removeServerForTests` + `MCP_WATCHDOG_HOST_AUTOCONFIRM=1`; live Cloud bridge host E2E.
- `npm run triage-e2e` / `npm run tier3-filesystem`; triage evidence pack under `docs/validation/triage-evidence/`.

### Fixed

- Failure toast when `maxRetries` is 0: emit on **degraded→failed** (previously only healthy/connecting→failed), so host CI / fast give-up paths still notify.
- `lastProbeError` preserved when display error becomes Max retries exceeded (Fix classification).
- Host trust-gate setup applies `requireApproval` before refresh (flaky healthy-without-approval).

### Changed

- Marketplace summary leads with Accept / Fix… / Remove and opt-in Cloud bridge.
- Watchdog Cloud settings describe opt-in self-host bridge (posts when enabled).
- GIF shot list is Accept-first: [docs/media/GIF-RECORDING.md](docs/media/GIF-RECORDING.md).

## [0.5.3] - 2026-10-30

### Fixed

- Overview no longer shows **Open a folder** when trust is pending: cache last webview HTML and re-apply on resolve/visibility; untrusted always shows **Review & allow**.
- Overview summary no longer claims “All N servers healthy” when some rows are Offline/disabled.
- Extension Host F5: `--disable-extensions` + `--profile-temp` to avoid duplicate view-id registration with marketplace/local copies.
- Host tests on macOS: bump `@vscode/test-electron` so the launcher resolves `Code` (not missing `Electron`).

### Changed

- Status bar chip prefix **`Watchdog:`** (was `MCP:`) so it does not collide with the editor’s MCP chip.
- Demo GIF: live EH still of Watchdog sidebar + illustrated kill→toast→Reconnect story; host suite covers real echo kill→alert.

### Added

- Docs: [docs/EXECUTION.md](docs/EXECUTION.md), [docs/GTM-PUBLISH.md](docs/GTM-PUBLISH.md), [docs/PAID-BOUNDARY.md](docs/PAID-BOUNDARY.md).
- `packages/probe-core` — HTTP pack fixtures, covenant-accurate `diffTools`, bridge scrub (names-only).
- `packages/cloud` — Watchdog Cloud MVP (monitor, bridge ingest, policy/trust plane, dashboard).
- Opt-in settings `mcpWatchdog.cloudBridge.enabled` / `.url` (default off).
- Direction scripts: `npm run t0`, `npm run t2`; fixture MCP server.
- CLA draft + CONTRIBUTING.
- **Restart editor MCP** toast action when the host exposes `workbench.mcp.*`.

## [0.5.2] - 2026-10-29

### Changed

- Declare **`capabilities.untrustedWorkspaces.supported: false`**: the extension does not activate in VS Code Restricted Mode (it launches user-configured MCP commands/URLs after its own trust gate).

## [0.5.1] - 2026-10-08

### Fixed

- **Multi-root Problems lint:** Diagnostics now cover `.vscode`/`.cursor` mcp.json in **all** workspace folders (not only the first).
- **Open MCP Config:** In multi-root workspaces, pick which folder to open or scaffold.
- Host tests assert `mcpWatchdog.exportIncidentMarkdown` is registered.
- Config lint coverage for `type: "sse"` (with/without `url`).

## [0.5.0] - 2026-10-08

### Added

- Opt-in **`mcpWatchdog.detectToolDrift`**: fingerprint sorted tool names; info toast on change (never forces `failed`).
- Opt-in **`mcpWatchdog.passiveHttpProbe`**: HTTP HEAD/GET before MCP; reachable-but-MCP-fail → degraded advisory.
- **SSE transport:** `type: "sse"` or `url` + `transport: "sse"`.
- **Multi-root workspaces:** merge mcp.json from all folders; trust key joins sorted paths.

## [0.4.0] - 2026-10-08

### Added

- **Incident timeline:** ring buffer of state transitions; command **MCP Watchdog: Export Incident Timeline (Markdown)**.
- **Latency sparklines:** Overview SVG sparkline from the last ~40 healthy ping samples per server.
- Extra MCP config layers: VS Code user `mcp.json`, Windsurf `mcp_config.json`, Claude Code `~/.claude.json`.
- HTTP **401 / Unauthorized** → `lastError: Auth required (HTTP 401)` (still `failed` / `degraded`; no new state).

## [0.3.0] - 2026-10-08

### Added

- **mcp.json Problems lint** (`mcpWatchdog.diagnostics.enabled`, default `true`).
- **Failure context** on failed/degraded servers (tree, Overview, tooltip).
- **`${env:VAR}` / `${userHome}`** expansion (`${input:…}` not expanded).
- Toast action **Quit Cursor** alongside Reconnect / Show Log / Reload Window / Mute.
- Opt-in **`mcpWatchdog.checkEmptyTools`** (`toolCount` advisory only).
- One-time **review prompt** after `mcpWatchdog.reviewAfterRecoveries` (default `3`).
- Status bar tooltip reachability disclaimer; `images/demo.gif` in README (absolute URL).
- Dense technical design document: [docs/TECHNICAL.md](./docs/TECHNICAL.md).
- Ops bench script `scripts/measure-ops.mjs`.

### Changed

- Host-fixture CI isolation for global MCP servers in host tests.
- [SECURITY.md](./SECURITY.md): supported versions **0.3.x**.
- TypeScript `module`/`moduleResolution` → `Node16`.
- README: Open VSX-first; Marketplace packaging uses Shields badges only (no untrusted SVG).

### Fixed

- `vsce package` blocked by untrusted Marketplace SVG badge / embedded SVG logo in README.
- Tool-drift advisory uses `toolDriftNote` (not `lastError`) so healthy servers do not look failed.

## [0.2.1] - 2026-06-10

### Fixed

- Exclude `launch/` and other dev-only paths from the published VSIX (`.vscodeignore`).

## [0.2.0] - 2026-05-29

### Added

- Vitest unit test infrastructure; pure `config-core.ts` module testable without VS Code host.
- **Trust gate:** `mcpWatchdog.requireApproval` (default `true`) — no stdio/HTTP connections until **Review & Allow**; per-workspace approval until config fingerprint changes.
- Command **MCP Watchdog: Review Trusted Servers**.
- **Probe modes:** `mcpWatchdog.probeMode` (`interval` default, `persistent` legacy); `mcpWatchdog.perServer` overrides.
- **Alerts:** `mcpWatchdog.notify` (`failures` default); failure toasts with Reconnect / Show Log / Reload Window / Mute 1h; flap detection consolidates noisy alerts.
- `mcpWatchdog.pingTimeoutMs`; live settings reload (500ms debounce); ±10% jitter on probe delays.
- Extension host tests (`npm run test:host`); CI matrix (lint, unit OS matrix, integration, host + xvfb).

### Changed

- **Default probe mode is now `interval`** — connect → ping → close each cycle (no long-lived duplicate stdio process between checks).
- SDK dependency tightened to `>=1.29.0 <2.0.0`.

### Security

- No MCP server execution before explicit user consent when `requireApproval` is true (default).

## [0.1.6] - 2026-05-29

### Changed

- **README:** replace retired Shields.io live Marketplace version badge with a static **Install** badge (Shields.io deprecated VS Marketplace API badges).

## [0.1.5] - 2026-05-16

### Added

- **Overview** webview dashboard (metrics, server list, reconnect actions) using VS Code theme colors and ui-ux-pro-max dev-tool palette (#22C55E healthy).
- View toolbar: **Refresh**, **Reconnect all**, **Open MCP config**; context menu **Reconnect** on Servers tree.
- **Show Output Log** command; codicon-based quick pick (no emoji icons).

### Changed

- Tree/status copy uses human-readable labels (**Healthy**, **Reconnecting**, **Failed**) and colored ThemeIcons.
- First-run and walkthrough open **Overview** first.

## [0.1.4] - 2026-05-16

### Added

- **Getting Started walkthrough** (`mcpWatchdog.getStarted`) explaining that the UI is in the activity bar, not the Extensions detail page.
- **First-run:** automatically focuses the **Servers** view once after install.

### Changed

- **Open Servers View** uses the standard `mcpWatchdog.servers.focus` command.

## [0.1.3] - 2026-05-16

### Fixed

- **Empty Servers view on Cursor:** read **`.cursor/mcp.json`** (`mcpServers`) and **`~/.cursor/mcp.json`**, not only **`.vscode/mcp.json`** (`servers`).
- **Empty view after opening a folder:** reload when workspace folders change; watch all MCP config paths.
- **Blank UI with no guidance:** tree **message**, **viewsWelcome**, and **Open MCP Config** command.

### Added

- **MCP Watchdog: Open MCP Config** — open or scaffold Cursor/VS Code MCP config files.

## [0.1.2] - 2026-05-16

### Added

- **README screenshots** for Marketplace/source listings: status bar (`MCP: 2/2`) and **Servers** tree (`images/screenshot-status-bar.png`, `images/screenshot-servers-view.png`).

### Changed

- **`repository` URL** in `package.json` set to **`https://github.com/vaibhav11123/mcp-watchdog`** (canonical form for Marketplace/GitHub linkage).
- **`.vscodeignore`:** tighten packaging excludes (`**/node_modules/**`, **`mcp-watchdog-test`** anywhere under the tree, **`*.vsix`**) so local fixture `node_modules` never ships inside the VSIX.

## [0.1.1] - 2026-05-16

### Changed

- **Extension icon:** 128×128 silhouette mark for Marketplace and activity bar (replaces placeholder).
- **`publisher`** in manifest set to **`mcp-watchdog`** to match the published listing.

## [0.1.0] - 2026-05-15

### Added

- Periodic MCP **ping** loop (configurable interval) with per-request timeout.
- **Exponential backoff** reconnect after ping/connect failures (configurable retries).
- **Window focus** hook for faster checks after sleep or context switch.
- **Status bar** aggregate health (`MCP: healthy/total`).
- **Servers** tree view (activity bar) with live state and ping latency.
- **Output / Log** channel “MCP Watchdog” with timestamps.
- Commands: show status, reconnect all, reconnect one, focus Servers view.
- Reads **`.vscode/mcp.json`** (`servers`); expands **`${workspaceFolder}`** in strings.
- Stdio and streamable HTTP transports via `@modelcontextprotocol/sdk`.

[0.5.8]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.8
[0.5.9]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.9
[0.5.10]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.10
[0.5.11]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.11
[0.5.12]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.12
[0.5.13]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.13
[0.5.14]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.14
[0.5.15]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.15
[0.5.16]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.16
[0.5.17]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.17
[0.5.18]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.18
[0.6.0]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.6.0
[Unreleased]: https://github.com/vaibhav11123/mcp-watchdog/compare/v0.6.0...HEAD
[0.5.7]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.7
[0.5.6]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.6
[0.5.5]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.5
[0.5.4]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.4
[0.5.3]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.3
[0.5.2]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.2
[0.5.1]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.5.1
[0.1.6]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.1.6
[0.1.5]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.1.5
[0.1.4]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.1.4
[0.1.3]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.1.3
[0.1.2]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.1.2
[0.1.1]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.1.1
[0.1.0]: https://github.com/vaibhav11123/mcp-watchdog/releases/tag/v0.1.0
