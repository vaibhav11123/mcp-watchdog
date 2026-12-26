import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEV_CACHE_DIR,
  main,
  planDevChecks,
  planUnit,
  readChanges,
  scriptWords,
  type UnitPlan,
} from '../../scripts/factory-dev';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const scripts = (
  JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  }
).scripts;

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function write(root: string, rel: string, text: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

/** A committed repo with one module, one data file and a test that names `src/lib`. */
function repo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-dev-'));
  temps.push(root);
  write(root, 'src/lib/leaf.ts', 'export const leaf = 1;\n');
  write(root, 'src/other.ts', 'export const other = 2;\n');
  write(root, 'reports/data.json', '{}\n');
  write(root, 'test/unit/scan.test.ts', "const dir = 'src/lib';\n");
  write(root, 'test/unit/plain.test.ts', "import '../../src/other';\n");
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'f'], {
    cwd: root,
  });
  return root;
}

function unitFor(root: string): UnitPlan {
  return planUnit(root, readChanges(root, 'HEAD'));
}

describe('factory:dev script words', () => {
  it('splits quoted globs and refuses anything that needs a shell', () => {
    expect(scriptWords('prettier --check "src/**/*.ts" \'a b\' x')).toEqual([
      'prettier',
      '--check',
      'src/**/*.ts',
      'a b',
      'x',
    ]);
    expect(() => scriptWords('tsc && eslint src')).toThrow(/needs a shell/);
    expect(() => scriptWords('eslint src | tee out')).toThrow(/needs a shell/);
  });
});

describe('factory:dev checks', () => {
  const related: UnitPlan = { mode: 'related', reason: 'r', files: ['src/a.ts'] };

  it('runs the package.json compile, lint and format arguments with tool caches', () => {
    const checks = planDevChecks(REPO_ROOT, scripts, related);
    const byName = Object.fromEntries(checks.map((check) => [check.name, check.argv]));
    const rest = (name: string): string[] => scriptWords(scripts[name]!).slice(1);

    expect(byName.compile!.slice(2)).toEqual([
      ...rest('compile'),
      '--incremental',
      '--tsBuildInfoFile',
      `${DEV_CACHE_DIR}/tsc.tsbuildinfo`,
    ]);
    expect(byName.lint!.slice(2)).toEqual([
      ...rest('lint'),
      '--cache',
      '--cache-strategy',
      'content',
      '--cache-location',
      `${DEV_CACHE_DIR}/eslint/`,
    ]);
    expect(byName.format!.slice(2)).toEqual([
      ...rest('format:check'),
      '--cache',
      '--cache-location',
      `${DEV_CACHE_DIR}/prettier.json`,
    ]);
    expect(byName.unit!.slice(2)).toEqual(['related', '--run', '--passWithNoTests', 'src/a.ts']);
    for (const argv of Object.values(byName)) {
      expect(argv[0]).toBe(process.execPath);
      expect(fs.existsSync(argv[1]!)).toBe(true);
    }
  });

  it('runs the whole suite or no unit step when the plan says so', () => {
    const full = planDevChecks(REPO_ROOT, scripts, { mode: 'full', reason: 'x' });
    expect(full.find((check) => check.name === 'unit')!.argv.slice(2)).toEqual(['run']);
    const skip = planDevChecks(REPO_ROOT, scripts, { mode: 'skip', reason: 'x' });
    expect(skip.map((check) => check.name)).toEqual(['compile', 'lint', 'format']);
  });

  it('refuses a script that no longer starts with its tool', () => {
    expect(() => planDevChecks(REPO_ROOT, { ...scripts, lint: 'biome lint src' }, related)).toThrow(
      /"lint" no longer starts with eslint/,
    );
  });
});

describe('factory:dev unit plan', { timeout: 30_000 }, () => {
  it('skips unit tests when nothing changed', () => {
    expect(unitFor(repo())).toEqual({ mode: 'skip', reason: 'nothing changed' });
  });

  it('runs tests related to changed modules plus tests that name their directory', () => {
    const root = repo();
    write(root, 'src/lib/leaf.ts', 'export const leaf = 3;\n');
    write(root, 'src/new.ts', 'export {};\n');
    expect(unitFor(root)).toEqual({
      mode: 'related',
      reason: 'tests importing 2 changed file(s) plus 1 test(s) that name them',
      files: ['src/lib/leaf.ts', 'src/new.ts', 'test/unit/scan.test.ts'],
    });
  });

  it('counts staged and committed-since-base changes', () => {
    const root = repo();
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    write(root, 'src/other.ts', 'export const other = 4;\n');
    execFileSync('git', ['add', '-A'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'g'], {
      cwd: root,
    });
    expect(planUnit(root, readChanges(root, 'HEAD')).mode).toBe('skip');
    expect(planUnit(root, readChanges(root, base))).toMatchObject({
      mode: 'related',
      files: ['src/other.ts'],
    });
  });

  it('runs the whole suite for data, config and deleted files', () => {
    let root = repo();
    write(root, 'reports/data.json', '{"a":1}\n');
    expect(unitFor(root)).toEqual({
      mode: 'full',
      reason: 'reports/data.json changed; tests may read it',
    });

    root = repo();
    write(root, 'package.json', '{}\n');
    expect(unitFor(root)).toEqual({ mode: 'full', reason: 'package.json changed' });

    root = repo();
    fs.rmSync(path.join(root, 'src/other.ts'));
    expect(unitFor(root)).toEqual({ mode: 'full', reason: 'src/other.ts was deleted' });
  });
});

describe('factory:dev arguments', () => {
  it('rejects unknown arguments', async () => {
    const stderr = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(await main(['--bogus'], REPO_ROOT)).toBe(2);
      expect(await main(['--since'], REPO_ROOT)).toBe(2);
    } finally {
      process.stderr.write = stderr;
    }
  });
});
