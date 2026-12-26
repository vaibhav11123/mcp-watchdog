/**
 * Network smoke for the wire tap: SDK client -> wire-tap proxy CLI ->
 * `npx @modelcontextprotocol/server-filesystem`. Exercises roots, revocation,
 * a roots change and the tagged active probe against the real server, then
 * checks the recorded log. Needs npx and the npm registry; not a unit test.
 * Runs on Linux and macOS (npx is spawned without a shell).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { parseWireTapLog, type FrameRecord, type WireTapRecord } from './format';
import { partitionProbeFrames, planProbeSchedule, runProbe } from './probe';

export const DEFAULT_FILESYSTEM_PACKAGE = '@modelcontextprotocol/server-filesystem@2.5.0';

export interface FilesystemSmokeResult {
  ok: boolean;
  logPath: string;
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
  probes: Array<{ point: string; boundary_event?: string; directories: string[] | null }>;
  serverInfo: { name: string | null; version: string | null } | null;
  negotiatedProtocolVersion: string | null;
  stderrSignals: string[];
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

function readLog(file: string): WireTapRecord[] {
  return fs.existsSync(file) ? parseWireTapLog(fs.readFileSync(file, 'utf8')).records : [];
}

export async function runFilesystemSmoke(
  options: { repoRoot?: string; pkg?: string; logPath?: string } = {},
): Promise<FilesystemSmokeResult> {
  const repoRoot = options.repoRoot ?? process.cwd();
  const pkg = options.pkg ?? DEFAULT_FILESYSTEM_PACKAGE;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-wiretap-smoke-'));
  const dirA = fs.realpathSync(fs.mkdtempSync(path.join(work, 'a-')));
  const dirB = fs.realpathSync(fs.mkdtempSync(path.join(work, 'b-')));
  fs.writeFileSync(path.join(dirB, 'shared.txt'), 'shared\n');
  const logPath = options.logPath ?? path.join(work, 'wire-tap.jsonl');
  const canary = `wiretap_smoke_canary_${Date.now()}abc`;

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs'),
      path.join(repoRoot, 'packages/reliability-bench/src/stdio/wireTapProxyMain.ts'),
      '--log',
      logPath,
      '--session',
      'filesystem-smoke',
      '--',
      'npx',
      '-y',
      pkg,
      dirA,
      dirB,
    ],
    cwd: work,
    env: {
      ...env,
      RELIABILITY_BENCH_UPSTREAM_ENV_JSON: JSON.stringify({ WIRETAP_SMOKE_TOKEN: canary }),
    },
    stderr: 'pipe',
  });
  let roots = [{ uri: pathToFileURL(dirA).href, name: 'a' }];
  const client = new Client(
    { name: 'wiretap-filesystem-smoke', version: '1.0.0' },
    { capabilities: { roots: { listChanged: true } } },
  );
  client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots }));
  const schedule = planProbeSchedule(['revoke-roots', 'restore-b']);
  const probes: FilesystemSmokeResult['probes'] = [];
  const checks: FilesystemSmokeResult['checks'] = [];
  const stderrSeen = (type: string) =>
    readLog(logPath).some((r) => r.kind === 'stderr' && r.signal?.type === type);
  const settle = (type: string) => waitFor(() => stderrSeen(type), 15_000);
  const probe = async (i: number) => {
    const obs = await runProbe(client, schedule[i], { timeoutMs: 30_000 });
    probes.push({ ...schedule[i], directories: obs.directories });
  };

  await client.connect(transport);
  try {
    checks.push({ name: 'roots applied', ok: await settle('allowed_directories_updated') });
    await probe(0);
    await probe(1);
    roots = [];
    await client.sendRootsListChanged();
    checks.push({ name: 'access revoked logged', ok: await settle('access_revoked') });
    await probe(2);
    await probe(3);
    roots = [{ uri: pathToFileURL(dirB).href, name: 'b' }];
    await client.sendRootsListChanged();
    await waitFor(
      () =>
        readLog(logPath).filter(
          (r) => r.kind === 'stderr' && r.signal?.type === 'allowed_directories_updated',
        ).length >= 2,
      15_000,
    );
    await probe(4);
    const read = await client.callTool({
      name: 'read_text_file',
      arguments: { path: path.join(dirB, 'shared.txt') },
    });
    checks.push({ name: 'task read after restore', ok: read.isError !== true });
    await probe(5);
  } finally {
    await client.close();
  }
  await waitFor(() => readLog(logPath).at(-1)?.kind === 'session_end', 15_000);

  const records = readLog(logPath);
  const frames = records.filter((r): r is FrameRecord => r.kind === 'frame');
  const initResult = frames.find((f) => f.event?.type === 'initialize_result')?.event;
  const part = partitionProbeFrames(records);
  const logText = fs.readFileSync(logPath, 'utf8');
  checks.push(
    { name: 'session_start first', ok: records[0]?.kind === 'session_start' },
    { name: 'session_end last', ok: records.at(-1)?.kind === 'session_end' },
    { name: 'spawn recorded', ok: records.some((r) => r.kind === 'spawn') },
    { name: 'exit recorded', ok: records.some((r) => r.kind === 'exit') },
    { name: 'initialize_result recorded', ok: initResult !== undefined },
    {
      name: 'roots exchanges recorded',
      ok: frames.filter((f) => f.event?.type === 'roots_list_result').length >= 3,
    },
    {
      name: 'roots list_changed recorded',
      ok: frames.filter((f) => f.event?.type === 'roots_list_changed').length === 2,
    },
    {
      name: 'every probe partitioned',
      ok: part.probe.length === schedule.length * 2 && part.ambiguous.length === 0,
      detail: `probe=${part.probe.length} ambiguous=${part.ambiguous.length}`,
    },
    { name: 'no env value recorded', ok: !logText.includes(canary) },
    {
      name: 'probe sees revocation',
      ok: probes[2]?.directories?.length === 0 && probes[3]?.directories?.length === 0,
    },
  );
  return {
    ok: checks.every((c) => c.ok),
    logPath,
    checks,
    probes,
    serverInfo:
      initResult?.type === 'initialize_result'
        ? { name: initResult.server_info.name, version: initResult.server_info.version }
        : null,
    negotiatedProtocolVersion:
      initResult?.type === 'initialize_result' ? initResult.protocol_version : null,
    stderrSignals: records.flatMap((r) => (r.kind === 'stderr' && r.signal ? [r.signal.type] : [])),
  };
}
