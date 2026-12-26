#!/usr/bin/env node
/**
 * MCP-001 / EXP-CAT-02 / EXP-CAT-03 Reliability Bench CLI.
 * Usage:
 *   npm run reliability-bench -- --host stale-host|refreshing-host|broken-overwrite-host|all
 *   npm run reliability-bench -- --card EXP-CAT-02-stale-overwrite
 *   npm run reliability-bench -- --probe-codex
 *   npm run reliability-bench -- --observe-codex-catalog
 *   npm run reliability-bench -- --live-codex EXP-CAT-02-stale-overwrite
 *   npm run reliability-bench -- --discover [--budget 250]
 *   npm run reliability-bench -- --verify-four-way
 *   npm run reliability-bench -- --differential
 *   npm run reliability-bench -- --replay <schedule.json>
 *
 * Fixture-host results are NEVER a live Codex/Claude/Gemini finding.
 *
 * `--host ... --check` writes the pack and ledger under a fresh temp root instead
 * of the repo, so gate validation never rewrites committed evidence.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCatalogRaceB } from '../packages/reliability-bench/src/scenarios/catalogRace';
import type { HostKind } from '../packages/reliability-bench/src/adapters/hosts';
import { probeLiveCodexEnvironment } from '../packages/reliability-bench/src/adapters/codex';
import { runLiveAllClassesStdioMatrix } from '../packages/reliability-bench/src/adapters/tsSdkClient';
import {
  runLiveCodexCat02,
  type LiveCodexCat02Report,
} from '../packages/reliability-bench/src/scenarios/liveCodexCat02';
import {
  runLiveCodexCat04,
  type CodexFlagMode,
} from '../packages/reliability-bench/src/scenarios/liveCodexCat04';
import {
  PREWARM_MODES,
  type PrewarmMode,
} from '../packages/reliability-bench/src/scenarios/prewarmGate';
import { runCodexCatalogObserve } from '../packages/reliability-bench/src/scenarios/codexCatalogObserve';
import { runEqualBudgetBakeoff } from '../packages/reliability-bench/src/scenarios/bakeoff';
import { runFourWayMitigationCheck } from '../packages/reliability-bench/src/scenarios/fourWayMitigation';
import { runDiscoveryGenerator } from '../packages/reliability-bench/src/discover/explorer';
import { runLiveDifferentialSuite } from '../packages/reliability-bench/src/scenarios/liveDifferential';
import {
  BarrierSet,
  replaySchedule,
  type RecordedSchedule,
} from '../packages/reliability-bench/src/schedule';

const ALL_HOSTS: HostKind[] = ['stale-host', 'refreshing-host', 'broken-overwrite-host'];
const CARD_ID = 'EXP-CAT-02-stale-overwrite';

function suffixFor(host: HostKind): string {
  if (host === 'stale-host') return 'stale';
  if (host === 'refreshing-host') return 'refreshing';
  return 'broken-overwrite';
}

function goldName(host: HostKind): string {
  if (host === 'broken-overwrite-host') return 'gold-broken.json';
  if (host === 'refreshing-host') return 'gold-refreshing.json';
  return 'gold-stale.json';
}

function writePack(
  host: HostKind,
  result: Awaited<ReturnType<typeof runCatalogRaceB>>,
  root: string,
): string {
  const outDir = path.join(root, 'reproductions', 'MCP-001');
  fs.mkdirSync(outDir, { recursive: true });
  const suffix = suffixFor(host);
  const payload = JSON.stringify(result, null, 2);
  fs.writeFileSync(path.join(outDir, `last-run.${suffix}.json`), payload);
  fs.writeFileSync(
    path.join(outDir, `schedule.${suffix}.json`),
    JSON.stringify(result.schedule, null, 2),
  );
  fs.writeFileSync(
    path.join(outDir, `observation.${suffix}.json`),
    JSON.stringify(result.observation, null, 2),
  );
  fs.writeFileSync(path.join(outDir, 'last-run.json'), payload);
  fs.writeFileSync(path.join(outDir, 'schedule.json'), JSON.stringify(result.schedule, null, 2));
  fs.writeFileSync(
    path.join(outDir, 'observation.json'),
    JSON.stringify(result.observation, null, 2),
  );

  const rawDir = path.join(root, 'reports', 'raw');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.writeFileSync(path.join(rawDir, goldName(host)), payload);
  return outDir;
}

function appendKeepKill(
  result: Awaited<ReturnType<typeof runCatalogRaceB>>,
  root: string,
  opts?: { reset?: boolean },
): void {
  const ledgerPath = path.join(root, 'reports', 'keep-kill-ledger.jsonl');
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  if (opts?.reset) fs.writeFileSync(ledgerPath, '');
  const rows = [result.policies.notifyOnly, result.policies.pollOnly, result.policies.hybrid].map(
    (p) => ({
      id: p.id,
      scenario: 'MCP-001-B',
      client: result.host,
      hostRole: result.hostRole,
      vs: 'mcp_probe',
      missedNewTool: p.metrics.missedNewTool,
      protocolRequests: p.metrics.protocolRequests,
      discoveryLatencyMs: p.metrics.discoveryLatencyMs,
      decision: p.decision,
      note:
        p.id === 'A3-hybrid'
          ? 'measure only — do not crown until fault-injection comparison completes'
          : undefined,
    }),
  );
  fs.appendFileSync(ledgerPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

async function runOne(
  host: HostKind,
  root: string,
  opts?: { resetLedger?: boolean; seed?: number },
): Promise<void> {
  const result = await runCatalogRaceB({ host, seed: opts?.seed ?? 92831 });
  const outDir = writePack(host, result, root);
  appendKeepKill(result, root, { reset: opts?.resetLedger === true });
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        host: result.host,
        hostRole: result.hostRole,
        serverTools: result.serverTools,
        hostFinalTools: result.hostFinalTools,
        observation: result.observation,
        gates: result.gates,
        verdict: result.verdict,
        hostFacingCatalog: result.hostFacingCatalog,
        barrierOutcomes: result.barrierOutcomes,
        policies: result.policies,
        wrote: outDir,
      },
      null,
      2,
    )}\n`,
  );
}

function parseHost(raw: string | undefined): HostKind | 'all' {
  if (!raw || raw === 'all' || raw === 'both') return 'all';
  if (raw === 'refreshing-host' || raw === 'stale-host' || raw === 'broken-overwrite-host') {
    return raw;
  }
  return 'stale-host';
}

function loadCardOrThrow(cardId: string): void {
  const cardPath = path.join(process.cwd(), 'reproductions', 'MCP-002', 'experiment-card.yaml');
  if (!fs.existsSync(cardPath)) {
    throw new Error(`experiment card missing: ${cardPath}`);
  }
  const text = fs.readFileSync(cardPath, 'utf8');
  if (!text.includes(`id: ${cardId}`) && !text.includes(`id: ${CARD_ID}`)) {
    throw new Error(`card id mismatch; expected ${cardId} in ${cardPath}`);
  }
}

async function runCard(cardId: string): Promise<void> {
  loadCardOrThrow(cardId);
  let first = true;
  for (const host of ALL_HOSTS) {
    await runOne(host, process.cwd(), { resetLedger: first, seed: 92831 });
    first = false;
  }
}

function defaultCodexPinPath(): string {
  return path.join(
    process.cwd(),
    '.tools',
    'codex-pin',
    'node_modules',
    '@openai',
    'codex',
    'bin',
    'codex.js',
  );
}

async function runProbeCodex(): Promise<void> {
  const pin = process.env.CODEX_BIN || defaultCodexPinPath();
  const probe = await probeLiveCodexEnvironment({
    preferredPath: pin,
    extraSearchPaths: [defaultCodexPinPath()],
  });
  const outDir = path.join(process.cwd(), 'reports', 'raw');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'live-codex-probe.json');
  fs.writeFileSync(outPath, JSON.stringify(probe, null, 2));
  process.stdout.write(`${JSON.stringify({ ok: true, wrote: outPath, probe }, null, 2)}\n`);
  if (probe.blockers.length > 0) {
    process.stderr.write(
      `live CAT-02 blocked: ${probe.blockers.join(', ')} (verdict=${probe.liveCat02Verdict})\n`,
    );
  }
}

async function runLiveCodexCat04Cli(
  mode: CodexFlagMode,
  seeds: number[],
  prewarmMode: PrewarmMode,
  withDelta: boolean,
  modelTurn: boolean,
): Promise<void> {
  const startedAt = new Date().toISOString().replace(/[:.]/g, '-');
  const report = await runLiveCodexCat04({
    codexBin: process.env.CODEX_BIN || defaultCodexPinPath(),
    flagMode: mode,
    seeds,
    prewarmMode,
    withDelta,
    modelTurn,
  });
  const version = /(\d+\.\d+\.\d+)/.exec(report.codex.versionText)?.[1] ?? 'unknown';
  const outDir = path.join(process.cwd(), 'reports', 'raw');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(
    outDir,
    'live-codex-cat04',
    prewarmMode === 'natural' && withDelta
      ? `${version}-flag-${mode}-${startedAt}.json`
      : `${version}-flag-${mode}-prewarm-${prewarmMode}${withDelta ? '' : '-nodelta'}${modelTurn ? '-modelturn' : ''}-${startedAt}.json`,
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(scrubLocalPaths(report), null, 2)}\n`);
  process.stdout.write(
    `${JSON.stringify(
      {
        wrote: path.relative(process.cwd(), outPath),
        summary: report.summary,
        overall_verdict: report.overall_verdict,
        seeds: report.seeds.map((s) => ({
          seed: s.seed,
          attempt: s.attempt,
          verdict: s.verdict,
          acks: Object.values(s.acks).filter(Boolean).length,
          olderCatalogReleased: s.olderCatalogReleased,
          finalStatusTools: s.finalStatusTools,
          convergedAtMs: s.convergedAtMs,
          staleOverwriteCount: s.staleOverwriteCount,
          callable: { gamma: s.callable.gamma.ok, delta: s.callable.delta.ok },
          serverProcessCount: s.serverProcessCount,
        })),
      },
      null,
      2,
    )}\n`,
  );
}

/** Summarize every live-codex-cat02-<version>.json into reproductions/MCP-002/pin-compare.json. */
function runLiveCodexPinCompare(): void {
  const rawDir = path.join(process.cwd(), 'reports', 'raw');
  const files = fs
    .readdirSync(rawDir)
    .filter((f) => /^live-codex-cat02-\d+\.\d+\.\d+\.json$/.test(f))
    .sort();
  const pins = files.map((f) => {
    const { live } = JSON.parse(fs.readFileSync(path.join(rawDir, f), 'utf8')) as {
      live: LiveCodexCat02Report;
    };
    return {
      file: `reports/raw/${f}`,
      codex: live.codex.versionText,
      app_server_extra_args: live.app_server_extra_args,
      watchdog_sha: live.watchdog_sha,
      mcp_sdk_version: live.mcp_sdk_version,
      os: live.os,
      overall_verdict: live.overall_verdict,
      seeds: live.seeds.map((s) => ({
        seed: s.seed,
        verdict: s.verdict,
        reach_acked: Object.values(s.reachAck).every(Boolean),
        oracle_tools: s.oracleTools,
        status_tools_mid_hold: s.toolsBefore,
        status_tools_after: s.toolsAfter,
        converged_at_ms: s.convergedAtMs,
        server_process_count: s.serverProcessCount,
        gamma_callable: s.gammaCallable,
      })),
    };
  });
  const out = {
    card_id: CARD_ID,
    claim_scope: 'live_codex_thread_scoped_status_catalog',
    model_facing: 'not_observed',
    pins,
  };
  const outPath = path.join(process.cwd(), 'reproductions', 'MCP-002', 'pin-compare.json');
  fs.writeFileSync(outPath, `${JSON.stringify(out, null, 2)}\n`);
  process.stdout.write(
    `${JSON.stringify(
      {
        wrote: 'reproductions/MCP-002/pin-compare.json',
        pins: pins.map((p) => ({
          codex: p.codex,
          overall: p.overall_verdict,
          seeds: p.seeds.map((s) => s.verdict),
        })),
      },
      null,
      2,
    )}\n`,
  );
}

async function runLiveCodex(cardId: string): Promise<void> {
  loadCardOrThrow(cardId);
  const pin = process.env.CODEX_BIN || defaultCodexPinPath();
  const probe = await probeLiveCodexEnvironment({
    preferredPath: pin,
    extraSearchPaths: [defaultCodexPinPath()],
  });
  const outDir = path.join(process.cwd(), 'reports', 'raw');
  fs.mkdirSync(outDir, { recursive: true });

  if (!probe.binary) {
    const report = {
      card_id: cardId,
      claim: 'NOT a Codex CAT-02 reproduction',
      liveCat02Verdict: 'INCONCLUSIVE' as const,
      blockers: probe.blockers,
      binary: null,
      seeds: [] as unknown[],
      reproduction_rate: null,
      notes: probe.notes,
      prerequisiteCommands: probe.prerequisiteCommands,
    };
    const outPath = path.join(outDir, 'live-codex-cat02-BLOCKED.json');
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
    process.stdout.write(`${JSON.stringify({ ok: false, wrote: outPath, report }, null, 2)}\n`);
    process.exitCode = 2;
    return;
  }

  const live = await runLiveCodexCat02({
    cardId,
    codexBin: probe.binary.path,
    seeds: [1, 2, 3],
  });
  const version = /(\d+\.\d+\.\d+)/.exec(live.codex.versionText)?.[1] ?? 'unknown';
  const outPath = path.join(outDir, `live-codex-cat02-${version}.json`);
  fs.writeFileSync(outPath, JSON.stringify(scrubLocalPaths({ probe, live }), null, 2));

  const verdictsPath = path.join(outDir, `live-codex-cat02-${version}-seed-verdicts.json`);
  fs.writeFileSync(
    verdictsPath,
    JSON.stringify(
      scrubLocalPaths({
        card_id: cardId,
        claim_scope: live.claim_scope,
        codex: live.codex,
        app_server_extra_args: live.app_server_extra_args,
        watchdog_sha: live.watchdog_sha,
        overall_verdict: live.overall_verdict,
        claim: live.claim,
        reproduction_rate: live.reproduction_rate,
        seeds: live.seeds.map((s) => ({
          seed: s.seed,
          verdict: s.verdict,
          reachAck: s.reachAck,
          oracleTools: s.oracleTools,
          toolsMid: s.toolsBefore,
          toolsAfter: s.toolsAfter,
          convergedAtMs: s.convergedAtMs,
          serverProcessCount: s.serverProcessCount,
          gammaCallable: s.gammaCallable,
          gates: s.gates,
        })),
      }),
      null,
      2,
    ),
  );
  for (const s of live.seeds) {
    if (!s.schedule) continue;
    fs.writeFileSync(
      path.join(outDir, `live-codex-cat02-${version}-schedule-seed${s.seed}.json`),
      JSON.stringify(s.schedule, null, 2),
    );
  }

  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        wrote: outPath,
        verdicts: verdictsPath,
        overall_verdict: live.overall_verdict,
        claim: live.claim,
        codex: live.codex,
      },
      null,
      2,
    )}\n`,
  );
  if (live.overall_verdict !== 'FAIL' && live.overall_verdict !== 'PASS') {
    process.exit(2);
  }
}

async function runObserveCodexCatalog(): Promise<void> {
  const pin = process.env.CODEX_BIN || defaultCodexPinPath();
  const report = await runCodexCatalogObserve({ codexBin: pin });
  const outDir = path.join(process.cwd(), 'reports', 'raw');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'codex-catalog-observe.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  process.stdout.write(`${JSON.stringify({ ok: true, wrote: outPath, report }, null, 2)}\n`);
}

async function runDiscover(): Promise<void> {
  const bIdx = process.argv.indexOf('--budget');
  const budgetExecs = bIdx >= 0 ? Number(process.argv[bIdx + 1]) || 250 : 250;
  const report = scrubLocalPaths(
    await runEqualBudgetBakeoff({
      budgetExecs,
      seed: 92831,
      includeLiveConformance: true,
    }),
  );
  const outDir = path.join(process.cwd(), 'reports', 'raw');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'equal-budget-bakeoff.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        wrote: outPath,
        beatSimpleBaselines: report.beatSimpleBaselines,
        interpretation: report.interpretation,
        methods: report.methods,
      },
      null,
      2,
    )}\n`,
  );
}

function scrubLocalPaths<T>(value: T): T {
  const cwd = process.cwd();
  const home = os.homedir();
  const raw = JSON.stringify(value)
    .split(cwd)
    .join('<repo-root>')
    .split(home)
    .join('<home>')
    .replace(/\/var\/folders\/[^\s"\\]+/g, '<tmpdir>');
  return JSON.parse(raw) as T;
}

async function runVerifyFourWay(): Promise<void> {
  const sm = await runDiscoveryGenerator({
    strategy: 'state_machine',
    budgetExecs: 400,
    seed: 92831,
  });
  const cov = await runDiscoveryGenerator({
    strategy: 'coverage_guided',
    budgetExecs: 400,
    seed: 92831,
  });
  const report = await runFourWayMitigationCheck({
    discoveredFailures: [...sm.findings, ...cov.findings],
  });
  const allClassesStdio = await runLiveAllClassesStdioMatrix();
  const outDir = path.join(process.cwd(), 'reports', 'raw');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'four-way-mitigation.json');
  const stdioPath = path.join(outDir, 'live-all-classes-stdio.json');
  fs.writeFileSync(outPath, JSON.stringify(scrubLocalPaths(report), null, 2));
  fs.writeFileSync(stdioPath, JSON.stringify(scrubLocalPaths(allClassesStdio), null, 2));
  process.stdout.write(
    `${JSON.stringify({ ok: true, wrote: [outPath, stdioPath], report, allClassesStdio }, null, 2)}\n`,
  );
  if (!report.allFourPassed || !allClassesStdio.allSixPassed) {
    process.exitCode = 1;
  }
}

async function runAllClassesStdio(): Promise<void> {
  const report = await runLiveAllClassesStdioMatrix();
  const outDir = path.join(process.cwd(), 'reports', 'raw');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'live-all-classes-stdio.json');
  fs.writeFileSync(outPath, JSON.stringify(scrubLocalPaths(report), null, 2));
  process.stdout.write(
    `${JSON.stringify({ ok: report.allSixPassed, wrote: outPath, report }, null, 2)}\n`,
  );
  if (!report.allSixPassed) process.exitCode = 1;
}

async function runDifferential(): Promise<void> {
  const report = scrubLocalPaths(await runLiveDifferentialSuite({ bakeoffBudget: 250 }));
  const outDir = path.join(process.cwd(), 'reports', 'raw');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, 'live-differential-model-facing.json');
  const stdioPath = path.join(outDir, 'live-all-classes-stdio.json');
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  fs.writeFileSync(stdioPath, JSON.stringify(report.liveAllClassesStdio, null, 2));
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        wrote: [outPath, stdioPath],
        binariesDetected: report.binariesDetected,
        matrix: report.matrix,
        liveFourWayMitigation: report.liveFourWayMitigation,
        liveGammaInvocations: report.liveGammaInvocations,
        liveAllClassesStdio: {
          passedClasses: report.liveAllClassesStdio.passedClasses,
          totalClasses: report.liveAllClassesStdio.totalClasses,
          allSixPassed: report.liveAllClassesStdio.allSixPassed,
          classes: report.liveAllClassesStdio.classes.map((c) => ({
            failureClass: c.failureClass,
            scenarioCode: c.scenarioCode,
            guardOffVerdict: c.guardOffVerdict,
            guardOnVerdict: c.guardOnVerdict,
            liveToolCallCheck: c.liveToolCallCheck,
            passed: c.passed,
          })),
        },
        sdkFourWay: report.sdkFourWay,
        bakeoffMethods: report.bakeoff.methods,
        beatSimpleBaselines: report.bakeoff.beatSimpleBaselines,
      },
      null,
      2,
    )}\n`,
  );
}

async function runReplay(schedulePath: string): Promise<void> {
  const raw = fs.readFileSync(schedulePath, 'utf8');
  const schedule = JSON.parse(raw) as RecordedSchedule;
  const barriers = new BarrierSet();
  for (const s of schedule.steps) {
    if (s.op === 'wait') barriers.signal(s.barrier);
  }
  const res = await replaySchedule(schedule, barriers, { stepTimeoutMs: 2_000 });
  process.stdout.write(`${JSON.stringify({ ok: res.ok, schedulePath, res }, null, 2)}\n`);
  if (!res.ok) process.exitCode = 1;
}

async function main(): Promise<void> {
  if (process.argv.includes('--probe-codex')) {
    await runProbeCodex();
    return;
  }
  if (process.argv.includes('--observe-codex-catalog')) {
    await runObserveCodexCatalog();
    return;
  }
  if (process.argv.includes('--discover')) {
    await runDiscover();
    return;
  }
  if (process.argv.includes('--verify-four-way')) {
    await runVerifyFourWay();
    return;
  }
  if (process.argv.includes('--all-classes-stdio')) {
    await runAllClassesStdio();
    return;
  }
  if (process.argv.includes('--differential')) {
    await runDifferential();
    return;
  }
  const replayIdx = process.argv.indexOf('--replay');
  if (replayIdx >= 0) {
    const file = process.argv[replayIdx + 1];
    if (!file) throw new Error('--replay requires a schedule file path');
    await runReplay(file);
    return;
  }
  if (process.argv.includes('--live-codex-cat04')) {
    const flagIdx = process.argv.indexOf('--codex-flag');
    const mode = flagIdx >= 0 ? process.argv[flagIdx + 1] : 'on';
    if (mode !== 'on' && mode !== 'off') throw new Error('--codex-flag must be on|off');
    const seedsIdx = process.argv.indexOf('--seeds');
    const n = seedsIdx >= 0 ? Number(process.argv[seedsIdx + 1]) : 3;
    if (!Number.isInteger(n) || n < 1) throw new Error('--seeds must be a positive integer');
    const prewarmIdx = process.argv.indexOf('--prewarm');
    const prewarm = prewarmIdx >= 0 ? process.argv[prewarmIdx + 1] : 'natural';
    if (!(PREWARM_MODES as readonly string[]).includes(prewarm)) {
      throw new Error(`--prewarm must be one of ${PREWARM_MODES.join('|')}`);
    }
    await runLiveCodexCat04Cli(
      mode,
      Array.from({ length: n }, (_, i) => i + 1),
      prewarm as PrewarmMode,
      !process.argv.includes('--no-delta'),
      process.argv.includes('--model-turn'),
    );
    return;
  }
  if (process.argv.includes('--live-codex-pin-compare')) {
    runLiveCodexPinCompare();
    return;
  }
  const liveIdx = process.argv.indexOf('--live-codex');
  if (liveIdx >= 0) {
    const cardId = process.argv[liveIdx + 1] || CARD_ID;
    await runLiveCodex(cardId);
    return;
  }
  const cardIdx = process.argv.indexOf('--card');
  if (cardIdx >= 0) {
    const cardId = process.argv[cardIdx + 1] || CARD_ID;
    await runCard(cardId);
    return;
  }
  const idx = process.argv.indexOf('--host');
  const parsed = parseHost(idx >= 0 ? process.argv[idx + 1] : 'all');
  const root = process.argv.includes('--check')
    ? fs.mkdtempSync(path.join(os.tmpdir(), 'reliability-bench-check-'))
    : process.cwd();
  if (parsed === 'all') {
    let first = true;
    for (const host of ALL_HOSTS) {
      await runOne(host, root, { resetLedger: first });
      first = false;
    }
    return;
  }
  await runOne(parsed, root, { resetLedger: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
