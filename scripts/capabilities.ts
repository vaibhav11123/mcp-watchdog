/**
 * Generates packages/core/src/capabilities/capabilities.json from executable checks.
 *
 *   npx tsx scripts/capabilities.ts            # write the manifest
 *   npx tsx scripts/capabilities.ts --check    # exit 1 if the committed manifest is stale
 *   npx tsx scripts/capabilities.ts --vsix-list <file>   # use a saved `vsce ls` output
 *
 * Facts come from package.json, the extension and CLI bundles rebuilt in memory with the
 * exact options of their package.json build scripts, the built CLI's `--help`, the VSIX file
 * list from `vsce ls` (needs `npm run build` first, and the npm registry unless --vsix-list
 * is given), and the npm CLI package staged by scripts/pack-cli.mjs into a temp dir: its
 * `npm pack --dry-run --json` file list and its bin's `--help`.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build, type BuildOptions } from 'esbuild';
import ts from 'typescript';
import { CAPABILITY_CATALOG } from '../packages/core/src/capabilities/catalog';
import {
  deriveCapabilityManifest,
  mentionCandidates,
  NPM_PACKAGE_STAGER,
  referencedPaths,
  serializeCapabilityManifest,
  type BundleFacts,
  type CapabilityFacts,
  type NpmPackageFacts,
  type SettingFacts,
} from '../packages/core/src/capabilities/derive';
import type { CapabilityManifest } from '../packages/core/src/capabilities/schema';

export const ROOT = path.resolve(__dirname, '..');
export const MANIFEST_PATH = 'packages/core/src/capabilities/capabilities.json';
/** Pinned so the file list does not move with vsce releases; release.yml packages with vsce too. */
export const VSCE = '@vscode/vsce@4.1.1';

const toPosix = (p: string): string => p.replace(/\\/g, '/');

/** esbuild options from a package.json build script, so the facts describe what ships. */
export function esbuildOptionsFrom(script: string, root: string): BuildOptions {
  const args = script.trim().split(/\s+/);
  if (args[0] !== 'esbuild') throw new Error(`not an esbuild script: ${script}`);
  const entryPoints: string[] = [];
  const external: string[] = [];
  const alias: Record<string, string> = {};
  const opts: BuildOptions = {
    absWorkingDir: root,
    write: false,
    metafile: true,
    logLevel: 'silent',
  };
  for (const arg of args.slice(1)) {
    if (!arg.startsWith('--')) entryPoints.push(arg);
    else if (arg === '--bundle') opts.bundle = true;
    else if (arg.startsWith('--external:')) external.push(arg.slice('--external:'.length));
    else if (arg.startsWith('--format=')) opts.format = arg.slice(9) as BuildOptions['format'];
    else if (arg.startsWith('--platform=')) {
      opts.platform = arg.slice(11) as BuildOptions['platform'];
    } else if (arg.startsWith('--alias:')) {
      const [from, to] = arg.slice('--alias:'.length).split('=');
      alias[from!] = to!;
    } else if (arg.startsWith('--outfile=')) opts.outfile = arg.slice('--outfile='.length);
    else if (arg !== '--watch') throw new Error(`unhandled esbuild flag ${arg}`);
  }
  return { ...opts, entryPoints, external, alias };
}

function bundleInputs(metafile: { inputs: Record<string, unknown> }): string[] {
  return Object.keys(metafile.inputs)
    .map(toPosix)
    .filter((p) => !p.includes('node_modules/'))
    .sort();
}

/** Resolve literal registration arguments and uniquely declared string constants.
 * Do not count a command merely because its name appears elsewhere in the bundle.
 */
export function registeredCommandsFromBundle(text: string): string[] {
  const source = ts.createSourceFile(
    'bundle.js',
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const literals = new Map<string, string>();
  const declared = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const d of statement.declarationList.declarations) {
      if (!ts.isIdentifier(d.name)) continue;
      const name = d.name.text;
      if (declared.has(name)) {
        literals.delete(name);
        continue;
      }
      declared.add(name);
      if (d.initializer && ts.isStringLiteral(d.initializer))
        literals.set(name, d.initializer.text);
    }
  }
  const commands = new Set<string>();
  function visit(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'registerCommand' &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      node.expression.expression.name.text === 'commands'
    ) {
      const arg = node.arguments[0];
      const id =
        arg &&
        (ts.isStringLiteral(arg)
          ? arg.text
          : ts.isIdentifier(arg)
            ? literals.get(arg.text)
            : undefined);
      if (id) commands.add(id);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...commands].sort();
}

async function bundleFacts(
  script: string,
  root: string,
  candidates: readonly string[],
): Promise<{ facts: BundleFacts; text: string }> {
  const opts = esbuildOptionsFrom(script, root);
  const result = await build(opts);
  const text = result.outputFiles![0]!.text;
  const inputs = bundleInputs(result.metafile!);
  const registeredCommands = registeredCommandsFromBundle(text);
  const mentions = candidates.filter(
    (c) =>
      text.includes(`"${c}"`) ||
      text.includes(`'${c}'`) ||
      new RegExp(`\\.${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(text),
  );
  return {
    facts: { outfile: toPosix(String(opts.outfile)), inputs, registeredCommands, mentions },
    text,
  };
}

function helpOf(file: string, cwd: string): string {
  const run = spawnSync(process.execPath, [file, '--help'], {
    cwd,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (run.status !== 0) throw new Error(`${file} --help exited ${run.status}: ${run.stderr}`);
  return run.stdout;
}

/** Runs the freshly bundled CLI's `--help` from a temp dir, the way a user would. */
function cliHelpOf(bundleText: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpw-capabilities-'));
  try {
    const file = path.join(dir, 'cli.js');
    fs.writeFileSync(file, bundleText);
    return helpOf(file, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function vsceList(root: string): { lister: string; files: string[] } {
  const run = spawnSync('npx', ['--yes', VSCE, 'ls', '--no-dependencies'], {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 300_000,
  });
  if (run.status !== 0) {
    throw new Error(
      `vsce ls failed (exit ${run.status}); it needs the npm registry, or pass --vsix-list <file>`,
    );
  }
  return { lister: `${VSCE} ls --no-dependencies`, files: parseList(run.stdout) };
}

function parseList(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('npm warn'))
    .map(toPosix)
    .sort();
}

/** The parts of scripts/pack-cli.mjs the collector uses. */
interface CliStager {
  stage(opts: { dir: string }): Promise<{
    dir: string;
    manifest: { name: string; bin: Record<string, string> };
    bundle: { metafile: { inputs: Record<string, unknown> }; problems: string[] };
  }>;
  packDryRun(dir: string): { files: Array<{ path: string }> };
  checkPackResult(entry: { files: Array<{ path: string }> }, budget?: unknown): string[];
}

/** Stages the npm CLI package the way `npm run pack:cli` does, into a temp dir, and lists it. */
async function npmPackFacts(root: string, outfile: string): Promise<NpmPackageFacts | null> {
  const stager = path.join(root, NPM_PACKAGE_STAGER);
  if (!fs.existsSync(stager)) return null;
  const mod = (await import(pathToFileURL(stager).href)) as CliStager;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpw-capabilities-npm-'));
  try {
    const staged = await mod.stage({ dir });
    const dry = mod.packDryRun(staged.dir);
    const bins = Object.values(staged.manifest.bin);
    let help: string | null = null;
    if (bins.length > 0) {
      try {
        help = helpOf(path.join(staged.dir, bins[0]!), staged.dir);
      } catch {
        help = null;
      }
    }
    return {
      lister: `${NPM_PACKAGE_STAGER} stage + npm pack --dry-run --json`,
      name: staged.manifest.name,
      files: dry.files.map((f) => toPosix(f.path)).sort(),
      bin: staged.manifest.bin,
      bundle: {
        outfile,
        inputs: bundleInputs(staged.bundle.metafile),
        registeredCommands: [],
        mentions: [],
      },
      help,
      problems: [...staged.bundle.problems, ...mod.checkPackResult(dry)],
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

interface PackageJson {
  main?: string;
  bin?: string | Record<string, string>;
  name?: string;
  scripts?: Record<string, string>;
  contributes?: {
    commands?: Array<{ command: string }>;
    configuration?: { properties?: Record<string, Record<string, unknown>> };
  };
}

export type VsixSource = { kind: 'vsce' } | { kind: 'file'; file: string } | { kind: 'committed' };

export async function collectFacts(
  root: string = ROOT,
  vsix: VsixSource = { kind: 'vsce' },
): Promise<CapabilityFacts> {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as PackageJson;
  const scripts = pkg.scripts ?? {};
  const settings: Record<string, SettingFacts> = {};
  for (const [key, schema] of Object.entries(pkg.contributes?.configuration?.properties ?? {})) {
    const extra = schema.additionalProperties as
      | { properties?: Record<string, unknown> }
      | undefined;
    settings[key] = {
      default: schema.default,
      ...(Array.isArray(schema.tags) ? { tags: schema.tags as string[] } : {}),
      ...(extra?.properties ? { properties: Object.keys(extra.properties).sort() } : {}),
    };
  }
  const candidates = mentionCandidates(CAPABILITY_CATALOG, Object.keys(settings));

  const ext = scripts['build:ext']
    ? await bundleFacts(scripts['build:ext'], root, candidates)
    : null;
  const cli = scripts['build:cli'] ? await bundleFacts(scripts['build:cli'], root, []) : null;

  let vsixFacts: CapabilityFacts['vsix'];
  if (vsix.kind === 'file') {
    vsixFacts = {
      lister: `${VSCE} ls --no-dependencies`,
      files: parseList(fs.readFileSync(vsix.file, 'utf8')),
    };
  } else if (vsix.kind === 'committed') {
    const committed = readCommitted(root);
    const env = committed?.environments.find((e) => e.id === 'vscode-extension');
    vsixFacts = env?.artifact ?? null;
  } else {
    vsixFacts = vsceList(root);
  }

  const bin = typeof pkg.bin === 'string' ? { [pkg.name ?? 'bin']: pkg.bin } : (pkg.bin ?? {});
  return {
    packageJson: {
      main: pkg.main,
      bin,
      scripts,
      commands: (pkg.contributes?.commands ?? []).map((c) => c.command),
      settings,
    },
    existingPaths: [
      ...referencedPaths(CAPABILITY_CATALOG),
      ...Object.values(bin).map((b) => b.replace(/^\.\//, '')),
    ]
      .filter((p) => fs.existsSync(path.join(root, p)))
      .sort(),
    extensionBundle: ext?.facts ?? null,
    cliBundle: cli?.facts ?? null,
    cliHelp: cli ? cliHelpOf(cli.text) : null,
    vsix: vsixFacts,
    npmPackage: await npmPackFacts(root, 'packages/cli/dist/cli.js'),
  };
}

export function readCommitted(root: string = ROOT): CapabilityManifest | null {
  const file = path.join(root, MANIFEST_PATH);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')) as CapabilityManifest;
}

/** Status lines that differ between two manifests, for a readable `--check` failure. */
export function statusChanges(
  before: CapabilityManifest | null,
  after: CapabilityManifest,
): string[] {
  const out: string[] = [];
  for (const cap of after.capabilities) {
    const old = before?.capabilities.find((c) => c.id === cap.id);
    for (const [env, s] of Object.entries(cap.environments)) {
      const was = old?.environments[env as keyof typeof cap.environments]?.status ?? '(none)';
      if (was !== s.status) out.push(`${cap.id} in ${env}: ${was} -> ${s.status}`);
    }
  }
  for (const cap of before?.capabilities ?? []) {
    if (!after.capabilities.some((c) => c.id === cap.id)) out.push(`${cap.id}: removed`);
  }
  return out;
}

async function main(argv: string[]): Promise<number> {
  const check = argv.includes('--check');
  const listAt = argv.indexOf('--vsix-list');
  const vsix: VsixSource =
    listAt >= 0 && argv[listAt + 1] ? { kind: 'file', file: argv[listAt + 1]! } : { kind: 'vsce' };

  const facts = await collectFacts(ROOT, vsix);
  const { manifest, errors } = deriveCapabilityManifest(facts);
  if (errors.length > 0) {
    process.stderr.write(`Capability checks found contradictions:\n- ${errors.join('\n- ')}\n`);
    return 1;
  }
  const text = serializeCapabilityManifest(manifest);
  const file = path.join(ROOT, MANIFEST_PATH);
  const committed = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;

  if (check) {
    if (committed === text) {
      process.stdout.write(`${MANIFEST_PATH} is up to date.\n`);
      return 0;
    }
    const changes = statusChanges(readCommitted(), manifest);
    process.stderr.write(
      `${MANIFEST_PATH} is stale. Run: npm run build && npm run capabilities\n` +
        (changes.length
          ? `Status changes:\n- ${changes.join('\n- ')}\n`
          : 'Evidence or lists changed.\n'),
    );
    return 1;
  }
  fs.writeFileSync(file, text);
  const counts = new Map<string, number>();
  for (const c of manifest.capabilities) {
    for (const s of Object.values(c.environments))
      counts.set(s.status, (counts.get(s.status) ?? 0) + 1);
  }
  process.stdout.write(
    `Wrote ${MANIFEST_PATH}: ${manifest.capabilities.length} capabilities; ` +
      `${[...counts].map(([k, v]) => `${k} ${v}`).join(', ')}\n`,
  );
  return 0;
}

if (/capabilities\.ts$/.test(toPosix(process.argv[1] ?? ''))) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
