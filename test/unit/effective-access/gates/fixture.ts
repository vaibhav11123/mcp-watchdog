import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  evaluateGate,
  loadGateSpec,
  type GateEvalResult,
  type GateSpec,
} from '../../../../packages/reliability-bench/src/swarm/gate';

export const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
export const EA_SPEC_REL = 'reports/effective-access/factory/gates.json';
export const SPEC_REL = 'gates.json';

const temps: string[] = [];

export function cleanupTemps(): void {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function tempRoot(prefix = 'ea-gates-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

export function writeJson(root: string, rel: string, value: unknown): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
}

/** A dependency-aware spec with no predecessors; gates default to no predicates. */
export function eaSpec(
  gates: Record<string, Partial<GateSpec['gates'][string]>>,
  outputs: GateSpec['outputs'] = {},
  extra: Partial<GateSpec> = {},
): Record<string, unknown> {
  return {
    version: 2,
    dependencyAware: true,
    freshOnly: true,
    requiredIds: Object.keys(gates),
    excludeFromAll: [],
    scoreboardPath: 'factory/scoreboard.json',
    gateDir: 'factory/gates',
    outputs,
    gates: Object.fromEntries(
      Object.entries(gates).map(([id, entry]) => [id, { predicates: [], ...entry }]),
    ),
    ...extra,
  };
}

export async function evaluate(
  root: string,
  spec: Record<string, unknown>,
  ids: string[],
): Promise<Record<string, GateEvalResult>> {
  writeJson(root, SPEC_REL, spec);
  const loaded = loadGateSpec(root, SPEC_REL);
  const cache = new Map<string, GateEvalResult>();
  const results: Record<string, GateEvalResult> = {};
  for (const id of ids) {
    results[id] = await evaluateGate(id, { repoRoot: root, specPath: SPEC_REL }, loaded, cache);
  }
  return results;
}

export async function evaluateOne(
  root: string,
  spec: Record<string, unknown>,
  id: string,
): Promise<GateEvalResult> {
  return (await evaluate(root, spec, [id]))[id]!;
}
