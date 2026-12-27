/**
 * Runs the scorer (`main.ts`) as a separate process with a minimal
 * environment, so nothing from the controller's or an arm's process state can
 * reach it. Importable without the vscode module.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { OracleVerdict } from './history';

const ENV_NAMES = ['PATH', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'];

export interface ScorerProcessResult {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly verdict: OracleVerdict | null;
}

export function runScorerProcess(opts: {
  manifestPath: string;
  runDir: string;
  outPath?: string;
  timeoutMs?: number;
}): ScorerProcessResult {
  const repoRoot = path.resolve(__dirname, '../../../../..');
  const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
  const main = path.join(__dirname, 'main.ts');
  const outPath = opts.outPath ?? path.join(opts.runDir, 'oracle-verdict.json');
  const env: Record<string, string> = {};
  for (const name of ENV_NAMES) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  fs.rmSync(outPath, { force: true });
  const run = spawnSync(
    process.execPath,
    [tsxCli, main, '--manifest', opts.manifestPath, '--run', opts.runDir, '--out', outPath],
    { cwd: repoRoot, env, encoding: 'utf8', timeout: opts.timeoutMs ?? 120_000 },
  );
  let verdict: OracleVerdict | null = null;
  if (fs.existsSync(outPath))
    verdict = JSON.parse(fs.readFileSync(outPath, 'utf8')) as OracleVerdict;
  return { exitCode: run.status, stderr: run.stderr ?? '', verdict };
}
