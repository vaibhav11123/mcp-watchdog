#!/usr/bin/env node
/**
 * Executable walkthrough — fixture-driven structured events (no paid APIs).
 * Usage: node scripts/run-walkthrough.mjs --scenario discovery-failure
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');

// Load compiled diagnostics via tsx-less path: use dynamic import of built logic through vitest-free require of dist is hard;
// Instead shell out to a small inline evaluation using node --import tsx from package scripts.

const args = process.argv.slice(2);
const idx = args.indexOf('--scenario');
const scenario = idx >= 0 ? args[idx + 1] : 'discovery-failure';
const outIdx = args.indexOf('--out-dir');
const outDir =
  outIdx >= 0 && args[outIdx + 1]
    ? path.resolve(root, args[outIdx + 1])
    : process.env.WALKTHROUGH_OUT_DIR
      ? path.resolve(process.env.WALKTHROUGH_OUT_DIR)
      : path.join(root, 'docs/engineering/benchmarks/traces');
fs.mkdirSync(outDir, { recursive: true });

const sha = process.env.GITHUB_SHA || require('child_process').execSync('git rev-parse HEAD', { cwd: root }).toString().trim();

const scenarios = {
  'discovery-failure': {
    events: [
      { component: 'monitor', event: 'connect_ok', timestamp_ms: 0 },
      { component: 'monitor', event: 'ping_ok', timestamp_ms: 5 },
      { component: 'monitor', event: 'listTools_failed', timestamp_ms: 12 },
      { component: 'diagnose', event: 'discovery_failure', timestamp_ms: 13 },
      { component: 'ui', event: 'hostConnection_unknown', timestamp_ms: 14 },
    ],
    dims: {
      initialization: 'success',
      ping: 'success',
      discovery: 'failure',
      execution: 'not_tested',
      hostConnection: 'unknown',
    },
  },
  'auth-failure': {
    events: [
      { component: 'monitor', event: 'connect_ok', timestamp_ms: 0 },
      { component: 'monitor', event: 'ping_ok', timestamp_ms: 4 },
      { component: 'monitor', event: 'auth_rejected', timestamp_ms: 10 },
      { component: 'diagnose', event: 'auth.rejected', timestamp_ms: 11 },
    ],
    dims: {
      initialization: 'success',
      ping: 'success',
      discovery: 'not_tested',
      execution: 'not_tested',
      hostConnection: 'unknown',
    },
  },
  'recovery-verify': {
    events: [
      { component: 'monitor', event: 'before_failed', timestamp_ms: 0 },
      { component: 'fix', event: 'retry.probe', timestamp_ms: 20 },
      { component: 'monitor', event: 'after_healthy_with_evidence', timestamp_ms: 40 },
      { component: 'verifyRecovery', event: 'resolved_iff_postconditions_met', timestamp_ms: 41 },
    ],
    dims: {
      initialization: 'success',
      ping: 'success',
      discovery: 'unknown',
      execution: 'not_tested',
      hostConnection: 'unknown',
    },
  },
  'retry-abstain': {
    events: [
      { component: 'monitor', event: 'max_retries_exceeded', timestamp_ms: 0 },
      { component: 'diagnose', event: 'abstained', timestamp_ms: 1 },
    ],
    dims: {
      initialization: 'failure',
      ping: 'failure',
      discovery: 'not_tested',
      execution: 'not_tested',
      hostConnection: 'unknown',
    },
  },
};

const spec = scenarios[scenario];
if (!spec) {
  console.error(`Unknown scenario: ${scenario}. Known: ${Object.keys(scenarios).join(', ')}`);
  process.exit(1);
}

const trace = {
  scenario,
  // Fixture-driven narrative for docs/CI — not a live MCP process capture.
  kind: 'illustrative',
  source_revision: sha,
  generation: 1,
  ...spec.dims,
  events: spec.events,
};

const outPath = path.join(outDir, `${scenario}.json`);
fs.writeFileSync(outPath, JSON.stringify(trace, null, 2) + '\n');
console.log(JSON.stringify({ ok: true, scenario, outPath, source_revision: sha }, null, 2));
