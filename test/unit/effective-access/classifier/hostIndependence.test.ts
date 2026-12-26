import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.join(process.cwd(), 'packages/reliability-bench/src');
const CLASSIFIER = path.join(SRC, 'effectiveAccess/classifier');
const FORMATS = path.join(CLASSIFIER, 'historical/formats');
const HOST_NAME = /\b(claude|codex|gemini|anthropic|openai)\b/i;
const RUNTIME_ENTRIES = ['runtime.ts', 'qualityGate.ts', 'regression.ts', 'observation.ts'].map(
  (f) => path.join(CLASSIFIER, f),
);

function rel(file: string): string {
  return path.relative(process.cwd(), file).split(path.sep).join('/');
}

function relativeImports(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const out: string[] = [];
  for (const m of text.matchAll(/from\s+'(\.{1,2}\/[^']+)'/g)) {
    const base = path.resolve(path.dirname(file), m[1]);
    const candidates = [`${base}.ts`, path.join(base, 'index.ts')];
    const hit = candidates.find((c) => fs.existsSync(c));
    if (!hit) throw new Error(`${rel(file)}: cannot resolve ${m[1]}`);
    out.push(hit);
  }
  return out;
}

/** Every source file reachable from `entries` through relative imports. */
function importGraph(entries: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    queue.push(...relativeImports(file));
  }
  return seen;
}

function listTs(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? listTs(p) : e.name.endsWith('.ts') ? [p] : [];
  });
}

function insideFormats(file: string): boolean {
  return file.startsWith(FORMATS + path.sep);
}

describe('classifier host independence (static)', () => {
  it('names no host outside the format parsers, in the classifier or anything it imports', () => {
    const files = new Set([...listTs(CLASSIFIER), ...importGraph(listTs(CLASSIFIER))]);
    const offenders = [...files]
      .filter((f) => !insideFormats(f))
      .filter((f) => HOST_NAME.test(fs.readFileSync(f, 'utf8')))
      .map(rel);
    expect(offenders).toEqual([]);
  });

  it('keeps the runtime classifier, gate and regression detector free of the historical code', () => {
    const graph = [...importGraph(RUNTIME_ENTRIES)].map(rel);
    expect(graph.filter((f) => f.includes('/classifier/historical/'))).toEqual([]);
    expect(graph.length).toBeGreaterThan(RUNTIME_ENTRIES.length);
  });

  it('reaches the format parsers only through the registry lookup', () => {
    const importers = listTs(CLASSIFIER)
      .filter((f) => !insideFormats(f))
      .filter((f) => relativeImports(f).some(insideFormats))
      .map(rel);
    expect(importers).toEqual([
      'packages/reliability-bench/src/effectiveAccess/classifier/historical/verifier.ts',
    ]);
    const verifier = fs.readFileSync(path.join(CLASSIFIER, 'historical/verifier.ts'), 'utf8');
    expect(verifier).toMatch(/import \{ transcriptParserFor \} from '\.\/formats';/);
  });

  it('imports neither vscode nor a network or process module, and only the loader touches the filesystem', () => {
    for (const f of listTs(CLASSIFIER)) {
      const text = fs.readFileSync(f, 'utf8');
      expect(text, rel(f)).not.toMatch(/from 'vscode'|require\('vscode'\)/);
      expect(text, rel(f)).not.toMatch(/from 'node:(http|https|net|child_process)'/);
      if (!f.endsWith(`${path.sep}load.ts`)) expect(text, rel(f)).not.toMatch(/from 'node:fs'/);
    }
  });
});
