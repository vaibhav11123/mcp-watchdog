/**
 * Fleet Doctor candidate-selection screening CLI.
 *
 *   npx tsx packages/reliability-bench/src/fleetDoctor/screening/main.ts --out <dir>
 *     [--traces <ea-x9-live-evidence.jsonl.gz>] [--schedules 10000] [--chunk 500]
 *     [--first-seed 700000] [--skip-real]
 *
 * Resumable: deterministic stages go through the content-addressed cache in
 * `<dir>/cache`; real-process measurements are stored per episode in
 * `<dir>/real/` and reused only for the same manifest digest and measuring
 * code; every stage appends a line to `<dir>/ledger.jsonl`.
 * Rerunning after an interruption recomputes only what is missing.
 *
 * No live model calls, development episodes only.
 *
 * Importable without the vscode module.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { REPRODUCTION_SET, manifestFor } from '../reproduction/run';
import { ContentCache, RepetitionLedger, currentEnvironment, implementationDigest } from './cache';
import { CALL_KINDS, DEFAULT_CALIBRATION, type Calibration, type CallKind } from './costModel';
import { runPipeline, type PipelineResult } from './pipeline';
import {
  calibrateEpisode,
  summarizeReal,
  type RealCalibrationSummary,
  type RealEpisodeCalibration,
} from './realTier';
import { parseUnit, replayTraces, type TraceReplay } from './traceReplay';

export const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const FLEET_ROOT = path.resolve(__dirname, '..');
const DEFAULT_TRACES = '/cursor/stores/self/internal/ea-x9-live-evidence.jsonl.gz';

/**
 * Sources tier 1 imports (its full import graph, checked by a unit test).
 * Scenario manifests are not among them: tier 1 runs FD-13 schedules only.
 */
export const TIER1_SOURCES: readonly string[] = [
  'packages/core/src/access/evidence',
  'packages/reliability-bench/src/effectiveAccess/evidence',
  'packages/reliability-bench/src/effectiveAccess/protocolReference/contract.ts',
  'packages/reliability-bench/src/effectiveAccess/x1/matrix.ts',
  'packages/reliability-bench/src/fleetDoctor/evidence.ts',
  'packages/reliability-bench/src/fleetDoctor/vocabulary.ts',
  'packages/reliability-bench/src/fleetDoctor/evidenceGraph',
  'packages/reliability-bench/src/fleetDoctor/recovery',
  ...['simTier', 'candidate', 'compression', 'costModel', 'design'].map(
    (n) => `packages/reliability-bench/src/fleetDoctor/screening/${n}.ts`,
  ),
];

/** The tier-1 cache's implementation digest. */
export function tier1Implementation(): string {
  return implementationDigest(
    TIER1_SOURCES.map((p) => path.join(REPO_ROOT, p)),
    REPO_ROOT,
  );
}

/** Code a real-process measurement depends on: controller, tool server, scenario fixtures, the sweep. */
export function realImplementation(): string {
  const roots = [
    ...fs
      .readdirSync(FLEET_ROOT)
      .filter((n) => n !== 'screening')
      .map((n) => path.join(FLEET_ROOT, n)),
    path.join(__dirname, 'realTier.ts'),
    path.join(__dirname, 'compression.ts'),
  ];
  return implementationDigest(roots, REPO_ROOT);
}

type StoredMeasurement = RealEpisodeCalibration & { readonly implementation: string };

/**
 * A stored measurement is reused only for the same manifest digest and the
 * same measuring code; anything else (missing, unreadable, changed) is
 * measured again.
 */
export function reusableMeasurement(
  file: string,
  manifestDigest: string,
  implementation: string,
): RealEpisodeCalibration | null {
  try {
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StoredMeasurement>;
    if (stored.manifest_digest !== manifestDigest || stored.implementation !== implementation) {
      return null;
    }
    return stored as RealEpisodeCalibration;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** Tier 2: replay recorded live traces; deterministic, so cached on the archive digest. */
export function tier2(
  archive: string,
  cache: ContentCache,
  ledger: RepetitionLedger,
): { replay: TraceReplay; archive_sha256: string } | null {
  if (!fs.existsSync(archive)) return null;
  const bytes = fs.readFileSync(archive);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const lookup = cache.getOrCompute(
    {
      kind: 'tier2-replay',
      inputs: { archive_sha256: digest },
      implementation: implementationDigest([path.join(__dirname, 'traceReplay.ts')], REPO_ROOT),
      environment: currentEnvironment(),
    },
    () => {
      const lines = zlib.gunzipSync(bytes).toString('utf8').split('\n').filter(Boolean);
      return replayTraces(
        lines.map((l) => parseUnit(JSON.parse(l) as Parameters<typeof parseUnit>[0])),
      );
    },
  );
  ledger.record(lookup);
  return { replay: lookup.result, archive_sha256: digest };
}

/** Real-process calibration on the development reproduction set; measurements stored per episode. */
export async function realCalibration(
  dir: string,
  log: (line: Record<string, unknown>) => void,
): Promise<{ episodes: RealEpisodeCalibration[]; summary: RealCalibrationSummary }> {
  const episodes: RealEpisodeCalibration[] = [];
  const implementation = realImplementation();
  for (const ref of REPRODUCTION_SET) {
    const manifest = manifestFor(ref);
    const file = path.join(dir, `${manifest.episode_id}.json`);
    const stored = reusableMeasurement(file, manifest.manifest_digest, implementation);
    if (stored) {
      episodes.push(stored);
      log({ stage: 'real', episode: manifest.episode_id, reused: true });
      continue;
    }
    const e = await calibrateEpisode(manifest, REPO_ROOT, DEFAULT_CALIBRATION.evidence);
    writeJson(file, { ...e, implementation });
    episodes.push(e);
    log({
      stage: 'real',
      episode: manifest.episode_id,
      reused: false,
      wall_ms: Math.round(e.wall_ms),
    });
  }
  return { episodes, summary: summarizeReal(episodes) };
}

/** Merges measured values into the default calibration; returns the calibration and what changed. */
export function mergeCalibration(
  base: Calibration,
  t2: TraceReplay | null,
  real: RealCalibrationSummary | null,
  archiveDigest: string | null,
): Calibration {
  let cal: Calibration = { ...base, source: [...base.source] };
  if (t2) {
    const c = t2.calibration;
    cal = {
      ...cal,
      turn: c.turn,
      thought_tokens: c.thought_tokens,
      base_prompt_tokens: c.base_prompt_tokens,
      child_spawn_ms: c.child_spawn_ms,
      source: [
        `tier 2 (this run): ${c.exchanges_fitted} exchanges, archive sha256 ${archiveDigest ?? 'unknown'}`,
        ...cal.source,
      ],
    };
  }
  if (real) {
    const tool_ms = Object.fromEntries(
      CALL_KINDS.map((k) => [
        k,
        real.tool_ms_median[k] ?? real.tool_ms_median.probe ?? base.tool_ms[k],
      ]),
    ) as Record<CallKind, number>;
    cal = {
      ...cal,
      tool_ms,
      inventory_tokens_per_connection: real.inventory_tokens_per_connection,
      prior_evidence_tokens: real.prior_evidence_tokens,
      evidence_tokens_by_kind: real.evidence_tokens_by_kind,
      source: [
        `real calibration (this run): ${real.episodes} development episodes, ${real.calls} calls`,
        ...cal.source,
      ],
    };
  }
  return cal;
}

function compactResults(r: PipelineResult): unknown {
  return r.results.map((c) => ({
    id: c.config.id,
    origin: c.config.origin,
    config: c.config,
    correct_rate: c.correctness.correct_rate,
    violations: c.correctness.violations,
    examples: c.correctness.examples,
    latency_ms: c.latency_ms,
    recovery_ms: c.recovery_ms,
    tokens: c.tokens,
    model_turns: c.model_turns,
    calls: c.calls,
    recovery: c.recovery,
    delegation: c.delegation,
    profile: c.profile,
  }));
}

export async function main(argv: readonly string[]): Promise<number> {
  const value = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const outArg = value('--out');
  if (!outArg) {
    process.stderr.write(
      'usage: main.ts --out <dir> [--traces file] [--schedules N] [--chunk N] [--first-seed N] [--skip-real]\n',
    );
    return 2;
  }
  const out = path.resolve(outArg);
  fs.mkdirSync(out, { recursive: true });
  const ledgerFile = path.join(out, 'ledger.jsonl');
  const log = (line: Record<string, unknown>): void => {
    fs.appendFileSync(ledgerFile, `${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`);
  };
  const cache = new ContentCache(path.join(out, 'cache'));
  const ledger = new RepetitionLedger();
  log({ stage: 'start', argv, environment: currentEnvironment() });

  const t2 = tier2(value('--traces') ?? DEFAULT_TRACES, cache, ledger);
  if (t2)
    writeJson(path.join(out, 'tier2.json'), { archive_sha256: t2.archive_sha256, ...t2.replay });
  log({ stage: 'tier2', available: t2 !== null });

  const real = argv.includes('--skip-real')
    ? null
    : await realCalibration(path.join(out, 'real'), log);
  if (real) writeJson(path.join(out, 'real.json'), real.summary);

  const calibration = mergeCalibration(
    DEFAULT_CALIBRATION,
    t2?.replay ?? null,
    real?.summary ?? null,
    t2?.archive_sha256 ?? null,
  );
  writeJson(path.join(out, 'calibration.json'), calibration);

  const schedules = Number(value('--schedules') ?? 10000);
  const chunk = Number(value('--chunk') ?? 500);
  const firstSeed = Number(value('--first-seed') ?? 700000);
  const started = performance.now();
  const result = runPipeline({
    firstSeed,
    schedules,
    chunk,
    cache,
    implementation: tier1Implementation(),
    calibration,
    ledger,
    log,
  });
  const wall_ms = performance.now() - started;
  writeJson(path.join(out, 'results.json'), compactResults(result));
  writeJson(path.join(out, 'finalists.json'), result.finalists);
  writeJson(path.join(out, 'effects.json'), {
    effects: result.effects,
    inert_factors: result.inert_factors,
    follow_ups: result.follow_ups,
  });
  writeJson(path.join(out, 'queue.json'), result.queue);
  writeJson(path.join(out, 'summary.json'), {
    ...result,
    results: undefined,
    pipeline_wall_ms: wall_ms,
    live_requests: 0,
    live_tokens: 0,
  });
  log({ stage: 'done', finalists: result.finalists.map((f) => f.id), compute: result.compute });
  process.stdout.write(
    `${JSON.stringify({ finalists: result.finalists.map((f) => f.id), report: result.report, compute: result.compute }, null, 2)}\n`,
  );
  return 0;
}

if (require.main === module)
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exit(2);
    },
  );
