#!/usr/bin/env node
/**
 * Runs the compiled host tests (out-test/test/host) in parallel VS Code instances,
 * one per shard in scripts/host-shards.mjs. Each instance gets its own workspace
 * copy and profile (see .vscode-test.mjs).
 *
 *   node scripts/test-host.mjs            all shards in parallel
 *   node scripts/test-host.mjs --serial   every file in one instance
 *
 * VSCODE_VERSION picks the VS Code build (default stable). It is resolved and
 * downloaded once here, so the shards neither race on the download nor resolve
 * `stable` to different builds.
 *
 * Exit codes: 0 all shards passed, 1 a shard failed, 2 the shard map does not
 * match the compiled test files or VS Code could not be prepared.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { downloadAndUnzipVSCode } from '@vscode/test-electron';
import { HOST_SHARDS } from './host-shards.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const compiledDir = path.join(repoRoot, 'out-test', 'test', 'host');
const cli = path.join(repoRoot, 'node_modules', '@vscode', 'test-cli', 'out', 'bin.mjs');
const serial = process.argv.includes('--serial');

function checkShardMap() {
  const compiled = fs
    .readdirSync(compiledDir)
    .filter((f) => f.endsWith('.test.js'))
    .map((f) => f.slice(0, -'.test.js'.length));
  const assigned = Object.values(HOST_SHARDS).flat();
  const problems = [];
  for (const name of compiled) {
    const count = assigned.filter((a) => a === name).length;
    if (count !== 1) problems.push(`${name}.test.ts is in ${count} shards (want 1)`);
  }
  for (const name of new Set(assigned)) {
    if (!compiled.includes(name)) problems.push(`shard entry ${name} has no compiled test file`);
  }
  return problems;
}

/** Same endpoint and pick as @vscode/test-electron's own `stable` resolution. */
async function resolveVersion(requested) {
  if (requested !== 'stable') return requested;
  try {
    const res = await fetch(
      'https://update.code.visualstudio.com/api/releases/stable?released=true',
      {
        signal: AbortSignal.timeout(15_000),
      },
    );
    const [latest] = res.ok ? await res.json() : [];
    if (typeof latest === 'string' && latest) return latest;
  } catch {
    // Offline: let test-electron fall back to the newest local install.
  }
  return requested;
}

function runShard(shard, version) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli], {
      cwd: repoRoot,
      env: { ...process.env, VSCODE_VERSION: version, MCP_WATCHDOG_HOST_SHARD: shard },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const prefix = serial ? '' : `[${shard}] `;
    for (const [stream, out] of [
      [child.stdout, process.stdout],
      [child.stderr, process.stderr],
    ]) {
      createInterface({ input: stream }).on('line', (line) => out.write(`${prefix}${line}\n`));
    }
    child.on('error', (err) => {
      process.stderr.write(`${prefix}failed to start: ${err.message}\n`);
      resolve(1);
    });
    child.on('close', (code, signal) => {
      if (signal) process.stderr.write(`${prefix}killed by ${signal}\n`);
      resolve(code ?? 1);
    });
  });
}

const problems = checkShardMap();
if (problems.length > 0) {
  process.stderr.write(`scripts/host-shards.mjs is out of date:\n  ${problems.join('\n  ')}\n`);
  process.exit(2);
}

const version = await resolveVersion(process.env.VSCODE_VERSION || 'stable');
try {
  await downloadAndUnzipVSCode({ version });
} catch (err) {
  process.stderr.write(`could not prepare VS Code ${version}: ${err?.message ?? err}\n`);
  process.exit(2);
}

const shards = serial ? ['all'] : Object.keys(HOST_SHARDS);
const started = Date.now();
const codes = await Promise.all(shards.map((shard) => runShard(shard, version)));
const summary = shards.map((shard, i) => `${shard}=${codes[i]}`).join(' ');
process.stdout.write(
  `host shards ${summary} (VS Code ${version}, ${((Date.now() - started) / 1000).toFixed(1)}s)\n`,
);
process.exit(codes.some((code) => code !== 0) ? 1 : 0);
