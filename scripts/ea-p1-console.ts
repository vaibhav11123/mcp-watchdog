#!/usr/bin/env node
/**
 * Effective-access investigation console. Importable without the vscode module.
 *
 *   npx tsx scripts/ea-p1-console.ts --write     (regenerate the console from the evidence)
 *   npx tsx scripts/ea-p1-console.ts             (rebuild in memory; fail unless the committed console is current)
 *   npx tsx scripts/ea-p1-console.ts --compare   (compare the reports in this checkout with the published results)
 *
 * The console lives in reports/effective-access/console/. Rerun --write after
 * new evidence lands (live track, fresh-machine rerun); then rerun
 * scripts/ea-p1-lookcheck.py and --write once more so the outcome records the
 * layout guards for the new HTML.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  RESULTS_REL,
  checkConsole,
  compareResults,
  generateConsole,
  writeConsole,
} from '../packages/reliability-bench/src/effectiveAccess/console';
import {
  Evidence,
  SOURCES,
  isRecord,
} from '../packages/reliability-bench/src/effectiveAccess/console/evidence';
import { buildModel } from '../packages/reliability-bench/src/effectiveAccess/console/model';

function git(repoRoot: string, args: string[]): string {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
}

/** Last commit that touched any evidence input: the console's source permalink. */
export function evidenceCommit(repoRoot: string): string {
  const paths = SOURCES.map((s) => s.path).filter((p) => fs.existsSync(path.join(repoRoot, p)));
  const sha = git(repoRoot, ['log', '-1', '--format=%H', '--', ...paths]);
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error('could not resolve the commit of the evidence inputs');
  }
  return sha;
}

function uncommittedInputs(repoRoot: string): string[] {
  const paths = SOURCES.map((s) => s.path);
  const status = execFileSync('git', ['status', '--porcelain', '--', ...paths], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return status
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => l.slice(3));
}

export function main(argv: string[], repoRoot = process.cwd()): number {
  try {
    if (argv.includes('--compare')) {
      const publishedAbs = path.join(repoRoot, RESULTS_REL);
      const published = JSON.parse(fs.readFileSync(publishedAbs, 'utf8')) as unknown;
      if (!isRecord(published)) throw new Error(`${RESULTS_REL} is not a JSON object`);
      const observed = buildModel(Evidence.load(repoRoot), 'working-tree').results;
      const comparison = compareResults(published, observed);
      for (const d of comparison.disagree) {
        process.stdout.write(
          `disagree ${d.id}\n  published ${JSON.stringify(d.published)}\n  observed  ${JSON.stringify(d.observed)}\n`,
        );
      }
      process.stdout.write(
        `${JSON.stringify({
          command: 'ea:p1-console',
          compare: true,
          agree: comparison.agree,
          disagree: comparison.disagree.length,
          missing: comparison.missing,
          added: comparison.added,
        })}\n`,
      );
      return 0;
    }
    if (argv.includes('--write')) {
      const built = generateConsole(repoRoot, evidenceCommit(repoRoot));
      const files = writeConsole(repoRoot, built);
      const uncommitted = uncommittedInputs(repoRoot);
      process.stdout.write(
        `${JSON.stringify({
          command: 'ea:p1-console',
          write: true,
          ok: true,
          sourceCommit: built.model.sourceCommit,
          files,
          ...(uncommitted.length > 0
            ? {
                note: 'commit these inputs and rerun --write so the permalink includes them',
                uncommitted,
              }
            : {}),
        })}\n`,
      );
      return 0;
    }
    const check = checkConsole(repoRoot);
    process.stdout.write(
      `${JSON.stringify({ command: 'ea:p1-console', check: true, ...check })}\n`,
    );
    if (check.status !== 'current') {
      process.stderr.write(
        'the committed console is stale: run npx tsx scripts/ea-p1-console.ts --write\n',
      );
      return 1;
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'ea-p1 console failed closed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
