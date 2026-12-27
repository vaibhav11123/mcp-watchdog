import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUDGET_PATH,
  NODE_ENGINE,
  PACK_ALLOWLIST,
  ROOT,
  buildCliBundle,
  checkPackResult,
  cliBuildOptions,
  cliManifest,
  nonBuiltinExternals,
  nonBuiltinRequireLiterals,
  readBudget,
  readRootManifest,
} from '../../scripts/pack-cli.mjs';

type PackEntry = Parameters<typeof checkPackResult>[0];

function entry(paths: string[], size = 1000, unpackedSize = 5000): PackEntry {
  return {
    files: paths.map((p) => ({ path: p, size: 1, mode: 420 })),
    size,
    unpackedSize,
    entryCount: paths.length,
  } as PackEntry;
}

describe('npm CLI package manifest', () => {
  const rootPkg = readRootManifest();

  it('takes name and version from the extension manifest and declares no dependencies', () => {
    const m = cliManifest(rootPkg) as Record<string, unknown>;
    expect(m.name).toBe('mcp-watchdog');
    expect(m.version).toBe(rootPkg.version);
    for (const key of [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
      'scripts',
    ]) {
      expect(m).not.toHaveProperty(key);
    }
    expect(m.engines).toEqual({ node: NODE_ENGINE });
    expect(m.license).toBe(rootPkg.license);
    expect(m.repository).toEqual(rootPkg.repository);
  });

  it('points bin at the repo launcher and only allowlisted files', () => {
    const m = cliManifest(rootPkg);
    expect(m.bin).toEqual({ 'mcp-watchdog': 'bin/mcp-watchdog.mjs' });
    expect(fs.existsSync(path.join(ROOT, m.bin['mcp-watchdog']))).toBe(true);
    for (const f of m.files) expect(PACK_ALLOWLIST).toContain(f);
  });

  it('applies a version override without touching the root manifest', () => {
    const before = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
    expect(cliManifest(rootPkg, { version: '0.0.0-test.0' }).version).toBe('0.0.0-test.0');
    expect(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).toBe(before);
  });

  it('keeps the staged package out of the VSIX and out of git', () => {
    expect(fs.readFileSync(path.join(ROOT, '.vscodeignore'), 'utf8')).toMatch(/^packages\/\*\*$/m);
    const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
    expect(gitignore).toMatch(/^\/packages\/cli\/\*$/m);
    expect(gitignore).toMatch(/^!\/packages\/cli\/README\.md$/m);
  });
});

describe('npm pack content gate', () => {
  const budget = readBudget();

  it('passes exactly the allowlist within budget', () => {
    expect(checkPackResult(entry([...PACK_ALLOWLIST]), budget)).toEqual([]);
  });

  it('normalizes Windows separators', () => {
    const paths = PACK_ALLOWLIST.map((p: string) => p.replace(/\//g, '\\'));
    expect(checkPackResult(entry(paths), budget)).toEqual([]);
  });

  it.each([
    'dist/cli.js.map',
    'dist/extension.js',
    'test/unit/cli-package.test.ts',
    'reports/effective-access/console/index.html',
    'packages/reliability-bench/src/index.js',
    'package-budget.json',
    '.npmrc',
  ])('fails on %s', (extra) => {
    const problems = checkPackResult(entry([...PACK_ALLOWLIST, extra]), budget);
    expect(problems).toContain(`not allowlisted: ${extra}`);
  });

  it('fails when an allowlisted file is missing', () => {
    const problems = checkPackResult(
      entry(PACK_ALLOWLIST.filter((p: string) => p !== 'dist/cli.js')),
      budget,
    );
    expect(problems).toEqual(['missing: dist/cli.js']);
  });

  it('fails over the size budget', () => {
    const problems = checkPackResult(
      entry([...PACK_ALLOWLIST], budget.maxTarballBytes + 1, budget.maxUnpackedBytes + 1),
      budget,
    );
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^tarball .* exceeds budget/);
    expect(problems[1]).toMatch(/^unpacked .* exceeds budget/);
  });

  it('records a budget in the repo that fits the allowlist', () => {
    const raw = JSON.parse(fs.readFileSync(BUDGET_PATH, 'utf8'));
    expect(raw.maxFiles).toBe(PACK_ALLOWLIST.length);
    expect(raw.maxTarballBytes).toBeGreaterThan(0);
    expect(raw.maxUnpackedBytes).toBeGreaterThan(raw.maxTarballBytes);
  });
});

describe('CLI bundle has no install-time dependencies', () => {
  it('flags non-builtin externals and real require() calls only', () => {
    const metafile = {
      inputs: {},
      outputs: {
        'dist/cli.js': {
          imports: [
            { path: 'fs', kind: 'require-call', external: true },
            { path: 'node:crypto', kind: 'require-call', external: true },
            { path: 'src/cli/main.ts', kind: 'import-statement' },
            { path: '@modelcontextprotocol/sdk', kind: 'require-call', external: true },
          ],
        },
      },
    };
    expect(nonBuiltinExternals(metafile)).toEqual(['@modelcontextprotocol/sdk']);
    const code = [
      'var fs = require("fs"); var p = require("node:path"); var l = require("./local");',
      'var z = require("zod");',
      `equal.code = 'require("ajv/dist/runtime/equal").default';`,
      'x = (0, codegen_1._)`require("ajv-formats/dist/formats")`;',
    ].join('\n');
    expect(nonBuiltinRequireLiterals(code)).toEqual(['zod']);
  });

  it('build:cli bundles the SDK and leaves only Node built-ins external', async () => {
    const script = readRootManifest().scripts['build:cli'];
    expect(cliBuildOptions(script).platform).toBe('node');
    const outfile = path.join(os.tmpdir(), 'mcp-watchdog-cli-package-test', 'cli.js');
    const bundle = await buildCliBundle(outfile, { write: false });
    expect(bundle.problems).toEqual([]);
    expect(bundle.bytes).toBeLessThan(readBudget().maxUnpackedBytes);
    const inputs = Object.keys(bundle.metafile.inputs).map((p) => p.replace(/\\/g, '/'));
    expect(inputs.some((p) => p.includes('node_modules/@modelcontextprotocol/sdk/'))).toBe(true);
    expect(fs.existsSync(outfile)).toBe(false);
  }, 60_000);
});
