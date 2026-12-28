#!/usr/bin/env node
/**
 * Stage the terminal CLI as its own npm package and gate its contents. Never publishes.
 *
 *   node scripts/pack-cli.mjs                         build + stage packages/cli + content gate
 *   node scripts/pack-cli.mjs --pack-destination <d>  ...then write the .tgz into <d>
 *   node scripts/pack-cli.mjs --out <dir> --version-override <v> --no-gate
 *                                                     stage elsewhere (upgrade-check base build)
 *
 * The root package.json stays the VS Code extension manifest. The CLI manifest is generated
 * from it (same name and version, no dependencies: the SDK is bundled into dist/cli.js).
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STAGE_DIR = path.join(ROOT, 'packages', 'cli');
export const BUDGET_PATH = path.join(STAGE_DIR, 'package-budget.json');
export const CLI_BIN_NAME = 'mcp-watchdog';
export const NODE_ENGINE = '>=20';

/**
 * The Agent Skill ships next to the CLI it describes, so an installed CLI always carries the
 * matching skill. Listed file by file: a new reference file has to be added here on purpose.
 */
export const SKILL_FILES = Object.freeze([
  'skills/mcp-watchdog/SKILL.md',
  'skills/mcp-watchdog/references/approval.md',
  'skills/mcp-watchdog/references/commands.md',
  'skills/mcp-watchdog/references/contract.md',
]);

/** Every path `npm pack` may emit. Anything else fails the content gate. */
export const PACK_ALLOWLIST = Object.freeze([
  'LICENSE',
  'README.md',
  'bin/mcp-watchdog.mjs',
  'dist/cli.js',
  'package.json',
  ...SKILL_FILES,
]);

/** Files the stage step owns; README.md and package-budget.json in packages/cli are committed. */
const GENERATED = ['package.json', 'LICENSE', 'bin', 'dist', 'skills'];

export function readRootManifest(root = ROOT) {
  return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
}

/** The npm manifest for the CLI, derived from the extension manifest without changing it. */
export function cliManifest(rootPkg, { version } = {}) {
  return {
    name: rootPkg.name,
    version: version ?? rootPkg.version,
    description:
      'Terminal doctor for MCP server configs: probes each configured server with its own connection, names the cause of a failure and offers a fix. Never prints env or header values.',
    keywords: [
      'mcp',
      'model context protocol',
      'mcp server health',
      'mcp doctor',
      'claude code',
      'cli',
    ],
    homepage: rootPkg.homepage,
    bugs: rootPkg.bugs,
    repository: rootPkg.repository,
    license: rootPkg.license,
    bin: { [CLI_BIN_NAME]: 'bin/mcp-watchdog.mjs' },
    files: ['bin/mcp-watchdog.mjs', 'dist/cli.js', 'README.md', 'LICENSE', ...SKILL_FILES],
    engines: { node: NODE_ENGINE },
  };
}

/** esbuild options of the `build:cli` script, so the staged bundle is exactly what ships. */
export function cliBuildOptions(script, { outfile, write = true } = {}) {
  const args = script.trim().split(/\s+/);
  if (args[0] !== 'esbuild') throw new Error(`build:cli must start with esbuild: ${script}`);
  const opts = {
    absWorkingDir: ROOT,
    entryPoints: [],
    external: [],
    alias: {},
    define: {},
    write,
    metafile: true,
    logLevel: 'silent',
  };
  for (const arg of args.slice(1)) {
    const [flag, value] = arg.includes('=')
      ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
      : [arg, undefined];
    if (!arg.startsWith('--')) opts.entryPoints.push(arg);
    else if (arg === '--bundle') opts.bundle = true;
    else if (arg === '--minify') opts.minify = true;
    else if (arg.startsWith('--external:')) opts.external.push(arg.slice('--external:'.length));
    else if (arg.startsWith('--alias:')) {
      const [from, to] = arg.slice('--alias:'.length).split('=');
      opts.alias[from] = to;
    } else if (arg.startsWith('--define:')) {
      const [k, v] = arg.slice('--define:'.length).split('=');
      opts.define[k] = v;
    } else if (flag === '--format') opts.format = value;
    else if (flag === '--platform') opts.platform = value;
    else if (flag === '--target') opts.target = value.split(',');
    else if (flag === '--outfile' || flag === '--metafile' || flag === '--log-level') continue;
    else throw new Error(`pack-cli: unhandled esbuild flag in build:cli: ${arg}`);
  }
  if (outfile) opts.outfile = outfile;
  return opts;
}

/** Externals left in the bundle that are not Node built-ins (must be empty: no install-time deps). */
export function nonBuiltinExternals(metafile) {
  const bad = new Set();
  for (const out of Object.values(metafile.outputs)) {
    for (const imp of out.imports ?? []) {
      if (imp.external && !isBuiltin(imp.path)) bad.add(imp.path);
    }
  }
  return [...bad].sort();
}

/**
 * `require("x")` calls in the bundle that are neither relative nor built-in. A match that
 * starts right after a quote is code inside a string (ajv's standalone codegen), not a call.
 */
export function nonBuiltinRequireLiterals(code) {
  const bad = new Set();
  for (const m of code.matchAll(/(?<![\w$.'"`])require\(\s*["']([^"']+)["']\s*\)/g)) {
    const spec = m[1];
    if (spec.startsWith('.') || spec.startsWith('/') || isBuiltin(spec)) continue;
    bad.add(spec);
  }
  return [...bad].sort();
}

export async function buildCliBundle(outfile, { write = true } = {}) {
  const { build } = await import('esbuild');
  const script = readRootManifest().scripts['build:cli'];
  const result = await build(cliBuildOptions(script, { outfile, write }));
  const code = write
    ? fs.readFileSync(outfile, 'utf8')
    : Buffer.from(result.outputFiles[0].contents).toString('utf8');
  const problems = [
    ...nonBuiltinExternals(result.metafile).map((p) => `unbundled external import: ${p}`),
    ...nonBuiltinRequireLiterals(code).map((p) => `unbundled require(): ${p}`),
  ];
  return { metafile: result.metafile, bytes: Buffer.byteLength(code), problems };
}

export function readBudget(file = BUDGET_PATH) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Check one entry of `npm pack --dry-run --json` against the allowlist and the size budget.
 * Returns a list of human-readable violations (empty means pass).
 */
export function checkPackResult(entry, budget) {
  const problems = [];
  const files = entry.files.map((f) => f.path.replace(/\\/g, '/'));
  const allowed = new Set(PACK_ALLOWLIST);
  for (const f of files) if (!allowed.has(f)) problems.push(`not allowlisted: ${f}`);
  for (const f of PACK_ALLOWLIST) if (!files.includes(f)) problems.push(`missing: ${f}`);
  if (budget) {
    if (entry.size > budget.maxTarballBytes)
      problems.push(`tarball ${entry.size} B exceeds budget ${budget.maxTarballBytes} B`);
    if (entry.unpackedSize > budget.maxUnpackedBytes)
      problems.push(`unpacked ${entry.unpackedSize} B exceeds budget ${budget.maxUnpackedBytes} B`);
    if (entry.entryCount > budget.maxFiles)
      problems.push(`${entry.entryCount} files exceeds budget ${budget.maxFiles}`);
  }
  return problems;
}

/**
 * How to run npm without a shell: node + npm-cli.js next to this Node install. Windows .cmd
 * shims need a shell, and PowerShell/cmd quoting differs, so the shell is only a fallback.
 */
export function npmInvocation() {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(
      path.dirname(process.execPath),
      '..',
      'lib',
      'node_modules',
      'npm',
      'bin',
      'npm-cli.js',
    ),
  ];
  for (const c of candidates) {
    if (c && path.basename(c) === 'npm-cli.js' && fs.existsSync(c)) {
      return { command: process.execPath, prefix: [c], shell: false };
    }
  }
  return {
    command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
    prefix: [],
    shell: process.platform === 'win32',
  };
}

export function runNpm(args, { cwd, env } = {}) {
  const npm = npmInvocation();
  const res = spawnSync(npm.command, [...npm.prefix, ...args], {
    cwd,
    env: env ?? process.env,
    encoding: 'utf8',
    shell: npm.shell,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return res;
}

/** Parse npm's --json output; npm may print warnings before the JSON array on some versions. */
export function parseNpmJson(stdout) {
  const start = stdout.indexOf('[');
  if (start < 0) throw new Error(`npm produced no JSON: ${stdout.slice(0, 400)}`);
  return JSON.parse(stdout.slice(start));
}

/** Build the bundle and write the package into `dir`. Returns the manifest and bundle facts. */
export async function stage({ dir = STAGE_DIR, version, extraFiles = {} } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of GENERATED) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.tgz')) fs.rmSync(path.join(dir, f));
  if (path.resolve(dir) !== path.resolve(STAGE_DIR)) {
    fs.copyFileSync(path.join(STAGE_DIR, 'README.md'), path.join(dir, 'README.md'));
  }
  const bundle = await buildCliBundle(path.join(dir, 'dist', 'cli.js'));
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.copyFileSync(
    path.join(ROOT, 'bin', 'mcp-watchdog.mjs'),
    path.join(dir, 'bin', 'mcp-watchdog.mjs'),
  );
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(dir, 'LICENSE'));
  for (const rel of SKILL_FILES) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), path.join(dir, rel));
  }
  const manifest = cliManifest(readRootManifest(), { version });
  for (const [rel, content] of Object.entries(extraFiles)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
    manifest.files.push(rel);
  }
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return { dir, manifest, bundle };
}

export function packDryRun(dir) {
  const res = runNpm(['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: dir });
  if (res.status !== 0) throw new Error(`npm pack --dry-run failed (${res.status}): ${res.stderr}`);
  return parseNpmJson(res.stdout)[0];
}

export function pack(dir, destination) {
  fs.mkdirSync(destination, { recursive: true });
  const res = runNpm(['pack', '--json', '--ignore-scripts', '--pack-destination', destination], {
    cwd: dir,
  });
  if (res.status !== 0) throw new Error(`npm pack failed (${res.status}): ${res.stderr}`);
  const entry = parseNpmJson(res.stdout)[0];
  return { ...entry, tarball: path.join(destination, entry.filename) };
}

function parseArgs(argv) {
  const out = { gate: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') out.dir = path.resolve(argv[++i]);
    else if (a === '--pack-destination') out.packDestination = path.resolve(argv[++i]);
    else if (a === '--version-override') out.version = argv[++i];
    else if (a === '--no-gate') out.gate = false;
    else throw new Error(`pack-cli: unknown argument ${a}`);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const staged = await stage({ dir: args.dir, version: args.version });
  const problems = [...staged.bundle.problems];
  const dry = packDryRun(staged.dir);
  if (args.gate) problems.push(...checkPackResult(dry, readBudget()));
  const summary = {
    name: dry.name,
    version: dry.version,
    stageDir: staged.dir,
    files: dry.files.map((f) => ({ path: f.path, size: f.size })),
    entryCount: dry.entryCount,
    tarballBytes: dry.size,
    unpackedBytes: dry.unpackedSize,
  };
  if (problems.length === 0 && args.packDestination) {
    summary.tarball = pack(staged.dir, args.packDestination).tarball;
  }
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (problems.length > 0) {
    process.stderr.write(`pack-cli: FAIL\n${problems.map((p) => `  - ${p}`).join('\n')}\n`);
    process.exit(1);
  }
  process.stderr.write(
    `pack-cli: OK (${PACK_ALLOWLIST.length} allowlisted files, within budget)\n`,
  );
}

/**
 * Whether the module at `metaUrl` is the process entry point. Both sides go through the same
 * realpath (and case fold on Windows), so a mismatch can never turn a CI step into a silent no-op.
 */
export function isEntryPoint(metaUrl) {
  if (!process.argv[1]) return false;
  const norm = (p) => {
    let r;
    try {
      r = fs.realpathSync(p);
    } catch {
      r = path.resolve(p);
    }
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(fileURLToPath(metaUrl)) === norm(process.argv[1]);
}

if (isEntryPoint(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`pack-cli: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
