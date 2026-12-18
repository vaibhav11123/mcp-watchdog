/**
 * Registry field study: run Watchdog's own one-shot probe against real MCP
 * servers published in the official registry.
 *
 * Input is a manifest of registry entries (see corpus/registry-*.json). For each
 * entry the study records two separate things:
 *
 *   1. fetch  - can the published package be obtained and installed here at all
 *               (`npm install` into a scratch prefix, `uv tool install` for PyPI)
 *   2. probe  - what does Watchdog's own probe say once the package is local:
 *               healthy with a tool count, or a failure with its cause id
 *
 * Keeping the two apart matters: a cold `npx` download inside the probe would
 * otherwise be scored as a server fault. Nothing here re-implements a probe.
 *
 * Resumable: entries already present in the output file are skipped, so a long
 * run can be stopped and restarted without losing work.
 *
 *   npx tsx scripts/registry-field-study.ts --manifest corpus/registry-2026-12-18.json \
 *     --out docs/engineering/field-study/2026-12-18-raw.jsonl --concurrency 6
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { probeAvailability } from '../packages/detection-harness/src/probes/availability';
import type { CorpusEntry } from '../packages/detection-harness/src/types';

interface ManifestEntry {
  id: string;
  name: string;
  registryType: 'npm' | 'pypi';
  identifier: string;
  version: string;
}

interface Row {
  id: string;
  name: string;
  registryType: string;
  package: string;
  version: string;
  fetch: { ok: boolean; ms: number; error?: string };
  probe: {
    state?: string;
    causeId?: string;
    toolCount?: number;
    lastPingMs?: number;
    ms: number;
    detail?: string;
    lastError?: string;
  };
}

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`missing --${name}`);
}

function run(
  cmd: string,
  args: string[],
  timeoutMs: number,
): Promise<{ ok: boolean; ms: number; error?: string }> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stderr?.on('data', (d) => {
      stderr += String(d);
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, ms: Date.now() - started, error: `spawn: ${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const ms = Date.now() - started;
      if (code === 0) return resolve({ ok: true, ms });
      const tail = stderr.split('\n').filter(Boolean).slice(-2).join(' | ').slice(0, 300);
      resolve({ ok: false, ms, error: `exit ${code}: ${tail}` });
    });
  });
}

function installCommand(entry: ManifestEntry, scratch: string): { cmd: string; args: string[] } {
  if (entry.registryType === 'npm') {
    const prefix = path.join(scratch, 'npm', entry.id);
    fs.mkdirSync(prefix, { recursive: true });
    return {
      cmd: 'npm',
      args: [
        'install',
        '--prefix',
        prefix,
        '--no-audit',
        '--no-fund',
        '--loglevel',
        'error',
        `${entry.identifier}@${entry.version}`,
      ],
    };
  }
  return {
    cmd: 'uv',
    args: ['tool', 'install', '--force', `${entry.identifier}==${entry.version}`],
  };
}

function probeCommand(entry: ManifestEntry): { cmd: string; args: string[] } {
  return entry.registryType === 'npm'
    ? { cmd: 'npx', args: ['-y', `${entry.identifier}@${entry.version}`] }
    : { cmd: 'uvx', args: [`${entry.identifier}==${entry.version}`] };
}

async function studyEntry(entry: ManifestEntry, scratch: string): Promise<Row> {
  const inst = installCommand(entry, scratch);
  const fetched = await run(inst.cmd, inst.args, 180_000);

  const probeSpec = probeCommand(entry);
  const corpusEntry: CorpusEntry = {
    id: entry.id,
    label: 'healthy',
    probe: 'availability',
    server: { type: 'stdio', command: probeSpec.cmd, args: probeSpec.args },
    timeoutMs: 15_000,
  } as CorpusEntry;

  const started = Date.now();
  const outcome = await probeAvailability(corpusEntry as never, { timeoutMs: 15_000 });
  const ms = Date.now() - started;
  const ev = (outcome.evidence ?? {}) as Record<string, unknown>;

  return {
    id: entry.id,
    name: entry.name,
    registryType: entry.registryType,
    package: entry.identifier,
    version: entry.version,
    fetch: { ok: fetched.ok, ms: fetched.ms, error: fetched.error },
    probe: {
      state: typeof ev.state === 'string' ? ev.state : undefined,
      causeId: outcome.causeId,
      toolCount: typeof ev.toolCount === 'number' ? ev.toolCount : undefined,
      lastPingMs: typeof ev.lastPingMs === 'number' ? ev.lastPingMs : undefined,
      ms,
      detail: outcome.detail,
      lastError: typeof ev.lastError === 'string' ? String(ev.lastError).slice(0, 200) : undefined,
    },
  };
}

async function main() {
  const manifestPath = arg('manifest');
  const outPath = arg('out');
  const concurrency = Number(arg('concurrency', '6'));
  const scratch = arg('scratch', path.join(os.tmpdir(), 'watchdog-field-study'));

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as ManifestEntry[];
  const done = new Set<string>();
  if (fs.existsSync(outPath)) {
    for (const line of fs.readFileSync(outPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        done.add(JSON.parse(line).id as string);
      } catch {
        /* partial line from an interrupted write */
      }
    }
  }
  const queue = manifest.filter((m) => !done.has(m.id));
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const out = fs.createWriteStream(outPath, { flags: 'a' });
  console.log(
    `manifest ${manifest.length}, done ${done.size}, todo ${queue.length}, concurrency ${concurrency}`,
  );

  let index = 0;
  let finished = 0;
  async function worker() {
    while (index < queue.length) {
      const entry = queue[index++];
      const row = await studyEntry(entry, scratch);
      out.write(`${JSON.stringify(row)}\n`);
      finished += 1;
      const verdict = row.fetch.ok
        ? `${row.probe.state ?? '?'}${row.probe.causeId ? `/${row.probe.causeId}` : ''}`
        : 'fetch-failed';
      console.log(`[${finished}/${queue.length}] ${entry.id} ${entry.identifier} ${verdict}`);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  out.end();
  console.log(`wrote ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
