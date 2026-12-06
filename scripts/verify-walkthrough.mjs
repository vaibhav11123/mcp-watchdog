#!/usr/bin/env node
/** Docs/CI gate: read-only walkthrough checks, Mermaid fences, source paths, no secrets. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];

function mustExist(rel) {
  const p = path.join(root, rel);
  if (!fs.existsSync(p)) errors.push(`missing: ${rel}`);
  return p;
}

for (const rel of [
  'WALKTHROUGH.md',
  'ARCHITECTURE.md',
  'docs/engineering/EVIDENCE.md',
  'docs/engineering/SUPPORT-MATRIX.md',
  'docs/engineering/protocol-compatibility.md',
  'docs/engineering/diagram-style.md',
  'docs/validation/E2E-JOURNEYS.md',
]) {
  mustExist(rel);
}

function validateTraceDir(dir, label) {
  if (!fs.existsSync(dir)) return;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    const raw = fs.readFileSync(path.join(dir, f), 'utf8');
    if (/api[_-]?key|secret|password|BEGIN RSA/i.test(raw)) {
      errors.push(`secret-like content in ${label} trace ${f}`);
    }
    const j = JSON.parse(raw);
    if (!j.source_revision) errors.push(`${label} trace ${f} missing source_revision`);
    if (j.kind !== 'illustrative' && j.kind !== 'observed') {
      errors.push(`${label} trace ${f} missing kind (illustrative|observed)`);
    }
  }
}

// Run walkthrough scenarios into an isolated temporary directory (never mutates tracked files)
const tmpTracesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'watchdog-walkthrough-verify-'));
try {
  for (const scenario of ['discovery-failure', 'auth-failure', 'recovery-verify', 'retry-abstain']) {
    const r = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/run-walkthrough.mjs'), '--scenario', scenario, '--out-dir', tmpTracesDir],
      {
        cwd: root,
        encoding: 'utf8',
      },
    );
    if (r.status !== 0) errors.push(`walkthrough ${scenario} failed: ${r.stderr || r.stdout}`);
  }
  validateTraceDir(tmpTracesDir, 'generated');
} finally {
  fs.rmSync(tmpTracesDir, { recursive: true, force: true });
}

// Validate checked-in traces without modifying them
validateTraceDir(path.join(root, 'docs/engineering/benchmarks/traces'), 'checked-in');

// Mermaid fence sanity on key docs
for (const rel of ['WALKTHROUGH.md', 'ARCHITECTURE.md']) {
  const text = fs.readFileSync(path.join(root, rel), 'utf8');
  const fences = [...text.matchAll(/```mermaid\n([\s\S]*?)```/g)];
  for (const m of fences) {
    const body = m[1];
    if (/[^`]style\s+\w+|classDef/.test(body)) {
      errors.push(`${rel}: avoid Mermaid style/classDef (dark-mode fragile)`);
    }
  }
  if (!text.includes('```mermaid')) {
    errors.push(`${rel}: expected at least one mermaid diagram`);
  }
}

// Required source anchors exist
for (const rel of [
  'src/extension.ts',
  'src/monitor.ts',
  'src/trust.ts',
  'src/observationFromStatus.ts',
  'src/guardConfigEdit.ts',
  'src/catalogGuardHost.ts',
  'packages/probe-core/src/diagnostics/classify.ts',
  'packages/probe-core/src/diagnostics/diagnose.ts',
  'packages/probe-core/src/diagnostics/evidence.ts',
  'packages/probe-core/src/guard/catalogGuard.ts',
]) {
  mustExist(rel);
}

if (errors.length) {
  console.error('verify-walkthrough FAILED:');
  for (const e of errors) console.error(' -', e);
  process.exit(1);
}
console.log('verify-walkthrough OK');
