/**
 * FD-G02 reproduction CLI.
 *
 *   npx tsx packages/reliability-bench/src/fleetDoctor/reproduction/main.ts --check [golden.json]
 *     Replays the pinned set, compares each run with the golden fingerprints and
 *     reruns each episode with the recorder off (observer-effect check).
 *     Exit 0 when everything matches; otherwise exit 1 and one line per
 *     diverged field (path, expected value, value seen).
 *
 *   ... main.ts --write [golden.json]
 *     Replays the pinned set and writes the golden fingerprints.
 *
 *   ... main.ts --episode development/S2/0 [--campaign-seed N] [--no-record] --out fp.json
 *     Fingerprints one generated episode (any family, e.g. F4 episodes on a
 *     machine with the pinned filesystem server).
 *
 *   ... main.ts --compare a.json b.json [--parts schedule,injections]
 *     Compares two fingerprint files from different machines.
 *
 * Importable without the vscode module.
 */

import fs from 'node:fs';
import path from 'node:path';
import { FLEET_ORACLE_VERSION, type ScenarioFamilyId, type Split } from '../vocabulary';
import {
  compareFingerprints,
  formatDifferences,
  type FingerprintDifference,
  type FingerprintPart,
  type RunFingerprint,
} from './fingerprint';
import {
  REPRODUCTION_CAMPAIGN_SEED,
  REPRODUCTION_SET,
  manifestFor,
  runReproduction,
  type EpisodeRef,
} from './run';

export const GOLDEN_SCHEMA = 'fleet-reproduction-golden/v1' as const;
export const REPO_ROOT = path.resolve(__dirname, '../../../../..');
export const DEFAULT_GOLDEN = path.join(
  REPO_ROOT,
  'reports/fleet-doctor/reproduction/fd-g02-golden.json',
);

export interface GoldenFile {
  readonly schema: typeof GOLDEN_SCHEMA;
  readonly campaign_seed: number;
  readonly oracle_version: string;
  /** The machine that wrote the file; not compared. */
  readonly produced_on: { readonly platform: string; readonly arch: string; readonly node: string };
  readonly episodes: readonly (EpisodeRef & { readonly fingerprint: RunFingerprint })[];
}

export interface EpisodeCheck {
  readonly episode_id: string;
  readonly golden: readonly FingerprintDifference[];
  readonly observer_effect: readonly FingerprintDifference[];
}

export interface CheckReport {
  readonly ok: boolean;
  readonly platform: string;
  readonly episodes: readonly EpisodeCheck[];
}

export async function writeGolden(file = DEFAULT_GOLDEN): Promise<GoldenFile> {
  const episodes = [];
  for (const ref of REPRODUCTION_SET) {
    const run = await runReproduction({ manifest: manifestFor(ref), repoRoot: REPO_ROOT });
    episodes.push({ ...ref, fingerprint: run.fingerprint });
  }
  const golden: GoldenFile = {
    schema: GOLDEN_SCHEMA,
    campaign_seed: REPRODUCTION_CAMPAIGN_SEED,
    oracle_version: FLEET_ORACLE_VERSION,
    produced_on: { platform: process.platform, arch: process.arch, node: process.version },
    episodes,
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, goldenText(golden));
  return golden;
}

/** One episode per line: the file is compared by field path, not read as a diff. */
function goldenText(golden: GoldenFile): string {
  const { episodes, ...head } = golden;
  const header = JSON.stringify(head, null, 2).replace(/\n}$/, '');
  const rows = episodes.map((e) => `    ${JSON.stringify(e)}`).join(',\n');
  return `${header},\n  "episodes": [\n${rows}\n  ]\n}\n`;
}

export function readGolden(file = DEFAULT_GOLDEN): GoldenFile {
  const golden = JSON.parse(fs.readFileSync(file, 'utf8')) as GoldenFile;
  if (golden.schema !== GOLDEN_SCHEMA) throw new Error(`${file}: not ${GOLDEN_SCHEMA}`);
  return golden;
}

/** Replays one golden episode, then reruns it with the recorder off. */
export async function checkEpisode(
  golden: GoldenFile,
  entry: GoldenFile['episodes'][number],
): Promise<EpisodeCheck> {
  const manifest = manifestFor(entry, golden.campaign_seed);
  const recorded = await runReproduction({ manifest, repoRoot: REPO_ROOT });
  const unrecorded = await runReproduction({ manifest, repoRoot: REPO_ROOT, recordWire: false });
  return {
    episode_id: manifest.episode_id,
    golden: compareFingerprints(entry.fingerprint, recorded.fingerprint),
    observer_effect: compareFingerprints(recorded.fingerprint, unrecorded.fingerprint, [
      'manifest',
      'schedule',
      'injections',
    ]),
  };
}

export async function checkGolden(file = DEFAULT_GOLDEN): Promise<CheckReport> {
  const golden = readGolden(file);
  const episodes: EpisodeCheck[] = [];
  for (const entry of golden.episodes) episodes.push(await checkEpisode(golden, entry));
  return {
    ok: episodes.every((e) => e.golden.length === 0 && e.observer_effect.length === 0),
    platform: `${process.platform}-${process.arch} node ${process.version}`,
    episodes,
  };
}

function parseEpisode(spec: string): EpisodeRef {
  const [split, family, index] = spec.split('/');
  if (!split || !family || !/^\d+$/.test(index ?? ''))
    throw new Error(`--episode expects <split>/<family>/<index>, got ${spec}`);
  return { split: split as Split, family: family as ScenarioFamilyId, index: Number(index) };
}

function readFingerprint(file: string): RunFingerprint {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as RunFingerprint;
}

export async function main(argv: readonly string[]): Promise<number> {
  const flag = (name: string) => argv.includes(name);
  const value = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const positional = (name: string) => {
    const v = value(name);
    return v && !v.startsWith('--') ? path.resolve(v) : undefined;
  };

  if (flag('--write')) {
    const file = positional('--write') ?? DEFAULT_GOLDEN;
    const golden = await writeGolden(file);
    process.stdout.write(`wrote ${golden.episodes.length} fingerprints to ${file}\n`);
    return 0;
  }
  if (flag('--check')) {
    const report = await checkGolden(positional('--check') ?? DEFAULT_GOLDEN);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    for (const e of report.episodes) {
      if (e.golden.length > 0)
        process.stderr.write(`golden mismatch:\n${formatDifferences(e.episode_id, e.golden)}\n`);
      if (e.observer_effect.length > 0)
        process.stderr.write(
          `observer effect (recorded vs not recorded):\n${formatDifferences(e.episode_id, e.observer_effect)}\n`,
        );
    }
    return report.ok ? 0 : 1;
  }
  if (flag('--episode')) {
    const ref = parseEpisode(value('--episode') ?? '');
    const seed = Number(value('--campaign-seed') ?? REPRODUCTION_CAMPAIGN_SEED);
    const run = await runReproduction({
      manifest: manifestFor(ref, seed),
      repoRoot: REPO_ROOT,
      recordWire: !flag('--no-record'),
    });
    const text = `${JSON.stringify(run.fingerprint, null, 2)}\n`;
    const out = value('--out');
    if (out) fs.writeFileSync(out, text);
    else process.stdout.write(text);
    return 0;
  }
  if (flag('--compare')) {
    const i = argv.indexOf('--compare');
    const [a, b] = [argv[i + 1], argv[i + 2]];
    if (!a || !b) throw new Error('--compare expects two fingerprint files');
    const parts = value('--parts')?.split(',') as FingerprintPart[] | undefined;
    const expected = readFingerprint(a);
    const diffs = compareFingerprints(expected, readFingerprint(b), parts);
    process.stdout.write(`${JSON.stringify({ ok: diffs.length === 0, diffs }, null, 2)}\n`);
    if (diffs.length > 0)
      process.stderr.write(`${formatDifferences(expected.episode_id, diffs)}\n`);
    return diffs.length === 0 ? 0 : 1;
  }
  process.stderr.write(
    'usage: main.ts --check [golden] | --write [golden] | --episode <split>/<family>/<index> [--campaign-seed N] [--no-record] [--out file] | --compare a.json b.json [--parts p,...]\n',
  );
  return 2;
}

if (require.main === module)
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(2);
    },
  );
