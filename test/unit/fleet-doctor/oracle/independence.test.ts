import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.join(process.cwd(), 'packages/reliability-bench/src');
const oracleDir = path.join(root, 'fleetDoctor/oracle');

/** Modules the oracle may load at runtime: itself, the shared schemas, and the digest they use. */
const ALLOWED = [
  /^fleetDoctor\/oracle\/[^/]+\.ts$/,
  /^fleetDoctor\/(vocabulary|manifest|finding)\.ts$/,
  /^effectiveAccess\/evidence\/digest\.ts$/,
  /^\.\.\/\.\.\/core\/src\/access\/evidence\/digest\.ts$/,
];
/** Type-only imports are erased; the diagnostic-side helpers in evidence.ts must never run here. */
const TYPE_ONLY = [
  /^fleetDoctor\/evidence\.ts$/,
  /^effectiveAccess\/evidence\/schema\.ts$/,
  /^\.\.\/\.\.\/core\/src\/access\/evidence\/schema\.ts$/,
];
const NETWORK = [
  'node:http',
  'node:https',
  'node:net',
  'node:tls',
  'node:dgram',
  'node:dns',
  'http',
  'https',
  'net',
];

interface Edge {
  from: string;
  spec: string;
  typeOnly: boolean;
}

function imports(file: string): Edge[] {
  const text = fs.readFileSync(file, 'utf8');
  const edges: Edge[] = [];
  const re = /(?:^|\n)\s*(import|export)\s+(type\s+)?[^'";]*?from\s+'([^']+)'/g;
  for (let m = re.exec(text); m; m = re.exec(text))
    edges.push({ from: file, spec: m[3], typeOnly: Boolean(m[2]) });
  for (const m of text.matchAll(/require\('([^']+)'\)/g))
    edges.push({ from: file, spec: m[1], typeOnly: false });
  return edges;
}

function resolve(from: string, spec: string): string {
  const base = path.resolve(path.dirname(from), spec);
  for (const c of [`${base}.ts`, path.join(base, 'index.ts')]) if (fs.existsSync(c)) return c;
  throw new Error(`cannot resolve ${spec} from ${from}`);
}

function runtimeClosure(): { modules: Set<string>; edges: Edge[] } {
  const modules = new Set<string>();
  const edges: Edge[] = [];
  const queue = fs
    .readdirSync(oracleDir)
    .filter((f) => f.endsWith('.ts'))
    .map((f) => path.join(oracleDir, f));
  while (queue.length) {
    const file = queue.pop()!;
    if (modules.has(file)) continue;
    modules.add(file);
    for (const e of imports(file)) {
      edges.push(e);
      if (!e.spec.startsWith('.') || e.typeOnly) continue;
      queue.push(resolve(file, e.spec));
    }
  }
  return { modules, edges };
}

const rel = (abs: string) => path.relative(root, abs).split(path.sep).join('/');

describe('oracle independence', () => {
  const { modules, edges } = runtimeClosure();

  it('loads only itself, the shared schemas and the digest at runtime', () => {
    const outside = [...modules].map(rel).filter((m) => !ALLOWED.some((a) => a.test(m)));
    expect(outside).toEqual([]);
  });

  it('touches evidence.ts (the diagnostic side) for types only', () => {
    const runtime = edges
      .filter((e) => e.spec.startsWith('.') && !e.typeOnly)
      .map((e) => rel(resolve(e.from, e.spec)))
      .filter((m) => TYPE_ONLY.some((t) => t.test(m)));
    expect(runtime).toEqual([]);
  });

  it('has no network, model or MCP client dependency (no LLM judge)', () => {
    const bare = edges.filter((e) => !e.spec.startsWith('.')).map((e) => e.spec);
    expect(
      bare.filter((s) => NETWORK.includes(s) || s.startsWith('@modelcontextprotocol')),
    ).toEqual([]);
    for (const file of modules)
      expect(fs.readFileSync(file, 'utf8'), rel(file)).not.toMatch(/\bfetch\(/);
  });

  it('is not reachable from the shipped extension or CLI', () => {
    const shipped: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith('.ts')) shipped.push(p);
      }
    };
    walk(path.join(process.cwd(), 'src'));
    for (const f of shipped) expect(fs.readFileSync(f, 'utf8'), f).not.toMatch(/fleetDoctor/);
    const ignore = fs.readFileSync(path.join(process.cwd(), '.vscodeignore'), 'utf8');
    expect(ignore.split('\n')).toContain('packages/**');
  });
});
