import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CORPUS_SPECS,
  bundleFiles,
  manifestOf,
  parseScorerArgs,
  runScorerProcess,
  scoreRun,
  simulate,
} from '../../../../packages/reliability-bench/src/fleetDoctor/oracle';

const repoRoot = process.cwd();
const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
const main = path.join(repoRoot, 'packages/reliability-bench/src/fleetDoctor/oracle/main.ts');

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-fleet-oracle-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeRun(extra: Record<string, string> = {}) {
  const run = simulate(manifestOf(CORPUS_SPECS.find((s) => s.id === 'oracle-s4-relevant')!));
  const hidden = path.join(tmp, 'hidden', 'manifest.json');
  const runDir = path.join(tmp, 'runs', 'r1');
  const files = bundleFiles({ ...run, extra }, hidden);
  fs.mkdirSync(path.dirname(hidden), { recursive: true });
  fs.writeFileSync(hidden, files.manifestText);
  for (const [rel, text] of files.files) {
    fs.mkdirSync(path.dirname(path.join(runDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(runDir, rel), text);
  }
  return { hidden, runDir, files };
}

describe('scorer process', () => {
  it('parses arguments and defaults the verdict into the run directory', () => {
    const a = parseScorerArgs(['--manifest', 'm.json', '--run', 'r']);
    expect(a.out).toBe(path.resolve('r', 'oracle-verdict.json'));
    expect(() => parseScorerArgs(['--run', 'r'])).toThrow(/usage/);
  });

  it('scores in a separate process and agrees with in-process scoring', () => {
    const { hidden, runDir, files } = writeRun();
    const r = runScorerProcess({ manifestPath: hidden, runDir });
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.verdict).toEqual(JSON.parse(JSON.stringify(scoreRun(files))));
    expect(r.verdict!.metrics!.end_to_end_correct).toBe(true);
  }, 60_000);

  it('fails closed with exit 1 when an agent-visible file leaks the manifest path', () => {
    const { hidden, runDir } = writeRun();
    fs.writeFileSync(
      path.join(runDir, 'delegation.jsonl'),
      `${JSON.stringify({ read: hidden })}\n`,
    );
    const r = runScorerProcess({ manifestPath: hidden, runDir });
    expect(r.exitCode).toBe(1);
    expect(r.verdict!.status).toBe('fail_closed');
    expect(r.verdict!.metrics).toBeNull();
    // Windows paths carry backslashes, which JSON escapes, so the hit may be raw or json_string.
    expect(r.verdict!.fail_closed[0].witness[0]).toMatchObject({
      source: 'delegation.jsonl',
      note: expect.stringMatching(/^manifest_path \((raw|json_string)\)$/),
    });
  }, 60_000);

  it('refuses a manifest stored inside the run directory', () => {
    const { runDir, files } = writeRun();
    const inside = path.join(runDir, 'answer.json');
    fs.writeFileSync(inside, files.manifestText);
    const r = spawnSync(process.execPath, [tsxCli, main, '--manifest', inside, '--run', runDir], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('outside the run directory');
  }, 60_000);

  it('runs gate FD-G01 with --self-test', () => {
    const r = spawnSync(process.execPath, [tsxCli, main, '--self-test'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(r.status, r.stderr).toBe(0);
    const out = JSON.parse(r.stdout) as { pass: boolean; kill_rate: number; survivors: unknown[] };
    expect(out).toMatchObject({ pass: true, kill_rate: 1, survivors: [] });
  }, 60_000);
});
