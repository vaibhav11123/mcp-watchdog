/**
 * Fleet Doctor independent scorer, run as its own process after the episode
 * ends (oracle-spec `independence.process`).
 *
 *   tsx packages/reliability-bench/src/fleetDoctor/oracle/main.ts \
 *     --manifest <hidden manifest path> --run <run dir> [--out <verdict path>]
 *
 * The manifest path is given only to this process and must lie outside the run
 * directory. Writes `fleet-oracle-verdict/v1` (default `<run>/oracle-verdict.json`).
 * Exit 0: scored. 1: failed closed. 2: usage or I/O error.
 *
 * `--self-test` instead runs gate FD-G01 over the built-in corpus and prints
 * the mutant kill rate; exit 0 only when every mutant is killed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { buildCorpus } from './corpus';
import { RUN_FILES } from './history';
import { MUTANTS, runMutantSuite } from './mutants';
import { scoreRun } from './score';

export interface ScorerArgs {
  readonly manifest: string;
  readonly run: string;
  readonly out: string;
}

export function parseScorerArgs(argv: readonly string[]): ScorerArgs {
  const get = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const manifest = get('--manifest');
  const run = get('--run');
  if (!manifest || !run) throw new Error('usage: --manifest <path> --run <dir> [--out <path>]');
  const runDir = path.resolve(run);
  return {
    manifest: path.resolve(manifest),
    run: runDir,
    out: path.resolve(get('--out') ?? path.join(runDir, RUN_FILES.verdict)),
  };
}

/** Every regular file under `dir`, keyed by POSIX path relative to it. */
export function readRunDir(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (abs: string, rel: string) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const childAbs = path.join(abs, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(childAbs, childRel);
      else if (entry.isFile()) files.set(childRel, fs.readFileSync(childAbs, 'utf8'));
    }
  };
  walk(dir, '');
  return files;
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** FD-G01: score the self-test corpus and its wrong-answer mutants; 0 only if every mutant dies. */
export function runSelfTest(): number {
  const r = runMutantSuite(buildCorpus());
  const pass = r.baselineCorrect && r.unexercised.length === 0 && r.killed === r.total;
  process.stdout.write(
    `${JSON.stringify(
      {
        gate: 'FD-G01',
        pass,
        baseline_correct: r.baselineCorrect,
        baseline_failures: r.baselineFailures,
        mutants: MUTANTS.length,
        applications: r.total,
        killed: r.killed,
        kill_rate: r.killRate,
        unexercised: r.unexercised,
        survivors: r.applications.filter((a) => !a.killed),
      },
      null,
      2,
    )}\n`,
  );
  return pass ? 0 : 1;
}

export function runScorer(argv: readonly string[]): number {
  if (argv[0] === '--self-test') return runSelfTest();
  let args: ScorerArgs;
  try {
    args = parseScorerArgs(argv);
    if (isInside(args.manifest, args.run))
      throw new Error('the hidden manifest must be read from outside the run directory');
  } catch (err) {
    process.stderr.write(`fleet oracle: ${(err as Error).message}\n`);
    return 2;
  }
  let verdict;
  try {
    const manifestText = fs.readFileSync(args.manifest, 'utf8');
    const files = readRunDir(args.run);
    files.delete(path.relative(args.run, args.out).split(path.sep).join('/'));
    verdict = scoreRun({ manifestText, manifestPath: args.manifest, files });
    fs.writeFileSync(args.out, `${JSON.stringify(verdict, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`fleet oracle: ${(err as Error).message}\n`);
    return 2;
  }
  process.stdout.write(
    `${verdict.episode_id ?? '?'}: ${verdict.status}` +
      (verdict.metrics ? `, end_to_end_correct=${verdict.metrics.end_to_end_correct}` : '') +
      '\n',
  );
  return verdict.status === 'scored' ? 0 : 1;
}

if (require.main === module) process.exitCode = runScorer(process.argv.slice(2));
