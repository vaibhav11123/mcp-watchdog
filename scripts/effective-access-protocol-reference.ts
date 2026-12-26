#!/usr/bin/env node
/**
 * ea-x1r protocol reference harness CLI. No host CLIs, no model, no spend.
 *
 *   npx tsx scripts/effective-access-protocol-reference.ts
 *       check mode: regenerate the contract table from the committed
 *       observations and compare byte for byte (no network)
 *   npx tsx scripts/effective-access-protocol-reference.ts --write
 *       regenerate the contract table from the committed observations
 *   npx tsx scripts/effective-access-protocol-reference.ts --live [--repeats 3] [--seed 1] [--out <dir>]
 *       install the pinned servers from npm (committed lockfiles) into a temp
 *       dir, run every cell, and write observations plus the contract table;
 *       harness failures are appended to failures.jsonl in the output dir
 */
import * as path from 'node:path';
import {
  REPORT_DIR,
  checkContractTable,
  writeContractTable,
} from '../packages/reliability-bench/src/effectiveAccess/protocolReference/contractTable';
import { runLive } from '../packages/reliability-bench/src/effectiveAccess/protocolReference/live';
import {
  appendFailureRecord,
  verifyFailureLog,
} from '../packages/reliability-bench/src/hygiene/failureLog';

const WORK_ORDER = 'ea-x1r-protocol-reference';
const FAILURE_LOG = 'failures.jsonl';

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  const reportDir = path.join(repoRoot, REPORT_DIR);
  try {
    if (argv.includes('--live')) {
      const repeats = Number(arg(argv, '--repeats') ?? '3');
      const seed = Number(arg(argv, '--seed') ?? '1');
      const outDir = path.resolve(repoRoot, arg(argv, '--out') ?? REPORT_DIR);
      const failureLog = path.join(outDir, FAILURE_LOG);
      let result: Awaited<ReturnType<typeof runLive>>;
      try {
        result = await runLive({
          repoRoot,
          outDir,
          repeats,
          seed,
          log: (line) => process.stderr.write(`${line}\n`),
        });
      } catch (error) {
        appendFailureRecord(failureLog, {
          workOrder: WORK_ORDER,
          outcome: 'harness_failed',
          reason: error instanceof Error ? error.message : String(error),
          detail: { seed, repeats },
        });
        throw error;
      }
      for (const failure of result.harnessErrors) {
        appendFailureRecord(failureLog, {
          workOrder: WORK_ORDER,
          outcome: 'harness_failed',
          reason: failure.error,
          detail: { cellId: failure.cellId, repeat: failure.repeat, seed },
        });
      }
      process.stdout.write(
        `${JSON.stringify({ command: 'live', ok: true, written: result.written, harnessErrors: result.harnessErrors.length })}\n`,
      );
      return 0;
    }
    if (argv.includes('--write')) {
      const written = writeContractTable(reportDir);
      process.stdout.write(`${JSON.stringify({ command: 'write', ok: true, written })}\n`);
      return 0;
    }
    const { ok: tableOk, problems } = checkContractTable(reportDir);
    const log = verifyFailureLog(path.join(reportDir, FAILURE_LOG));
    problems.push(...log.problems.map((problem) => `${FAILURE_LOG}: ${problem}`));
    const ok = tableOk && log.ok;
    process.stdout.write(`${JSON.stringify({ command: 'check', ok, problems })}\n`);
    return ok ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
