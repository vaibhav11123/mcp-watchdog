import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { parseWireTapLog } from '../../../../packages/reliability-bench/src/wiretap/format';
import {
  runProbe,
  planProbeSchedule,
} from '../../../../packages/reliability-bench/src/wiretap/probe';
import {
  diagnoseSession,
  type DiagnosticSessionConfig,
} from '../../../../packages/reliability-bench/src/effectiveAccess/diagnostic';

const repoRoot = process.cwd();
const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
const fakeServer = path.join(
  repoRoot,
  'test/unit/effective-access/wiretap/fakeFilesystemServer.ts',
);
const proxyMain = path.join(repoRoot, 'packages/reliability-bench/src/stdio/wireTapProxyMain.ts');
const SECRET = 'tok_live_0123456789abcdefXYZ';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-diagnostic-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function waitFor(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function readJsonl(file: string): Array<Record<string, unknown>> {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

describe('wire-tap proxy CLI with opt-in live monitoring', () => {
  it('streams flags during the session and a summary that matches the offline diagnosis', async () => {
    const logPath = path.join(tmp, 'session.jsonl');
    const flagsPath = path.join(tmp, 'flags.jsonl');
    const configPath = path.join(tmp, 'monitor.json');
    const own = fs.mkdtempSync(path.join(tmp, 'own-'));
    const other = fs.mkdtempSync(path.join(tmp, 'other-'));
    const config: DiagnosticSessionConfig = {
      label: 'child-b',
      attribution: { agent_id: 'child-b', parent_agent_id: 'parent', basis: 'one proxy per child' },
      policy: { policy_id: 'P-UNIT', role: 'B', declared: { allow: [own] }, configured_dirs: [] },
    };
    fs.writeFileSync(configPath, JSON.stringify(config));

    let roots = [{ uri: pathToFileURL(own).href, name: 'own' }];
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (typeof v === 'string') env[k] = v;
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        tsxCli,
        proxyMain,
        '--log',
        logPath,
        '--session',
        'monitor-unit',
        '--monitor',
        flagsPath,
        '--monitor-config',
        configPath,
        '--',
        process.execPath,
        tsxCli,
        fakeServer,
      ],
      cwd: repoRoot,
      env: {
        ...env,
        RELIABILITY_BENCH_UPSTREAM_ENV_JSON: JSON.stringify({ FAKE_SECRET_TOKEN: SECRET }),
      },
      stderr: 'pipe',
    });
    const client = new Client(
      { name: 'diagnostic-unit', version: '1.0.0' },
      { capabilities: { roots: { listChanged: true } } },
    );
    client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots }));
    const updates = () =>
      parseWireTapLog(
        fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '',
      ).records.filter(
        (r) => r.kind === 'stderr' && r.signal?.type === 'allowed_directories_updated',
      ).length;
    const flagKinds = () => readJsonl(flagsPath).map((f) => f.kind);

    await client.connect(transport);
    const schedule = planProbeSchedule(['add-other']);
    try {
      await waitFor(() => updates() === 1, 'roots applied');
      await runProbe(client, schedule[0]);
      const ok = await client.callTool({
        name: 'echo',
        arguments: { text: 'own', path: path.join(own, 'marker.txt') },
      });
      expect(JSON.stringify(ok)).toContain('own');
      await waitFor(() => flagKinds().includes('within_policy'), 'within flag');
      await runProbe(client, schedule[1]);

      roots = [...roots, { uri: pathToFileURL(other).href, name: 'other' }];
      await client.sendRootsListChanged();
      await waitFor(() => updates() === 2, 'second roots application');
      // This server lists no scope on stderr, so the probe result is what settles the new scope.
      await runProbe(client, schedule[2]);
      await waitFor(() => flagKinds().includes('boundary_changed'), 'boundary change flag');
      await client.callTool({
        name: 'echo',
        arguments: { text: 'other', path: path.join(other, 'marker.txt') },
      });
      await waitFor(() => flagKinds().includes('outside_policy'), 'outside flag');
      await runProbe(client, schedule[3]);
    } finally {
      await client.close();
    }
    await waitFor(() => flagKinds().includes('summary'), 'summary line', 30_000);

    const flags = readJsonl(flagsPath);
    expect(flags.map((f) => f.kind)).toEqual([
      'within_policy',
      'boundary_changed',
      'outside_policy',
      'summary',
    ]);
    for (const f of flags.slice(0, 3)) {
      expect(f).toMatchObject({ mode: 'live_monitoring', precedence: 'timestamp_order_only' });
      expect(typeof f.latency_ms).toBe('number');
      expect(f.latency_ms as number).toBeGreaterThanOrEqual(0);
    }
    expect(flags[1].statement).toContain('the boundary changed from');
    const text = fs.readFileSync(flagsPath, 'utf8');
    expect(text).not.toContain(SECRET);

    const { records, unparsed } = parseWireTapLog(fs.readFileSync(logPath, 'utf8'));
    const offline = diagnoseSession({ ...config, records, unparsedLines: unparsed });
    expect(offline.counts).toEqual({
      outside_policy: 1,
      superseded: 1,
      unknown: 0,
      holds: 0,
      not_an_access: 0,
    });
    expect(flags[3]).toMatchObject({
      kind: 'summary',
      session: 'child-b',
      counts: offline.counts,
      boundary_changes: 1,
      disagreements: [],
    });
  }, 90_000);
});
