import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliIo } from '../../../src/cli/commands/types';
import { resolvePointer, type CliDocument } from '../../../src/cli/contract';
import { emitJson } from '../../../src/cli/emitJson';
import { runCli } from '../../../src/cli/main';
import { renderText } from '../../../src/cli/output';
import { DEMO_SERVERS, runDemo, type DemoOptions } from '../../../src/demo/runDemo';
import {
  DEMO_DIR_PREFIX,
  createSandbox,
  isAlive,
  startedPids,
  sweepStaleSandboxes,
} from '../../../src/demo/sandbox';

const repoRoot = path.resolve(__dirname, '../../..');
const holdScript = path.join(__dirname, 'fixtures', 'holdDemo.ts');
const KEY = 'demo-sentinel-key-0123456789abcdef-never-print';

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-demo-test-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const sandboxesIn = (dir: string) =>
  fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith(DEMO_DIR_PREFIX)) : [];

async function waitGone(pids: readonly number[], ms = 10_000): Promise<number[]> {
  const end = Date.now() + ms;
  while (Date.now() < end && pids.some(isAlive)) await new Promise((r) => setTimeout(r, 50));
  return pids.filter(isAlive);
}

/** Runs the demo in-process and captures every pid its synthetic servers wrote. */
async function demo(extra: Partial<DemoOptions> = {}) {
  let pids: number[] = [];
  let root = '';
  const result = await runDemo({
    version: '0.0.0-test',
    invocation: 'mcp-watchdog',
    tmpRoot: tmp,
    apiKey: KEY,
    ...extra,
    onStage: async (stage, sandbox) => {
      root = sandbox.root;
      if (stage === 'cleanup') pids = startedPids(sandbox);
      await extra.onStage?.(stage, sandbox);
    },
  });
  return { result, doc: result.document!, pids, root };
}

interface DemoStep {
  step: string;
  servers?: Array<{ name: string; state: string; causeId?: string }>;
  plan?: Array<{ id: string }>;
  results?: Array<{ applied: boolean; after?: { state: string } }>;
  verified?: string;
}

const demoSteps = (doc: CliDocument) => doc.steps as DemoStep[];

function expectEnvelope(doc: CliDocument): void {
  expect(doc.schema).toBe('mcp-watchdog/cli/v1');
  expect(doc.ok).toBe(doc.exitCode === 0);
  for (const f of doc.findings) {
    expect(f.evidence.length, f.id).toBeGreaterThan(0);
    for (const p of f.evidence) expect(resolvePointer(doc, p), `${f.id} ${p}`).toBeDefined();
    if (f.basis === 'unknown') expect(f.indeterminate, f.id).toBeTruthy();
    else expect(f.confidence, f.id).toBeTruthy();
  }
  expect(new Set(doc.findings.map((f) => f.id)).size).toBe(doc.findings.length);
}

describe('mcp-watchdog demo', () => {
  it('diagnoses the synthetic failure, fixes and verifies it, and leaves nothing behind', async () => {
    const { result, doc, pids, root } = await demo();

    expect(result.exitCode).toBe(0);
    expectEnvelope(doc);
    expect(doc.command).toBe('demo');
    expect(doc.outcome).toBe('ok');
    expect(doc.simulation).toBe(true);
    expect(doc.summary).toMatch(/^Simulation on synthetic servers/);

    const steps = demoSteps(doc);
    expect(steps.map((s) => s.step)).toEqual(['doctor', 'fix']);
    const servers = Object.fromEntries(steps[0]!.servers!.map((s) => [s.name, s]));
    expect(servers[DEMO_SERVERS.healthy]!.state).toBe('healthy');
    expect(servers[DEMO_SERVERS.missingKey]!.state).not.toBe('healthy');
    expect(servers[DEMO_SERVERS.missingKey]!.causeId).toBe('auth.missing');
    expect(doc.findings.find((f) => f.id === `cause:${DEMO_SERVERS.missingKey}`)?.basis).toBe(
      'inferred',
    );

    const fix = steps[1]!;
    expect(fix.plan!.map((p) => p.id)).toEqual(['env.overlayFromProcess', 'retry.probe']);
    expect(fix.results!.every((r) => r.applied)).toBe(true);
    expect(fix.verified).toBe('resolved');
    expect(fix.results!.at(-1)!.after!.state).toBe('healthy');
    expect(doc.verification?.outcome).toBe('resolved');

    expect(pids.length).toBeGreaterThanOrEqual(3);
    expect(await waitGone(pids, 1_000)).toEqual([]);
    expect(fs.existsSync(root)).toBe(false);
    expect(sandboxesIn(tmp)).toEqual([]);
    expect(doc.cleanup).toMatchObject({
      tempDirRemoved: true,
      processesLeftRunning: 0,
      processesStarted: pids.length,
    });
  }, 60_000);

  it('labels both outputs a simulation and never prints the key value', async () => {
    const { result, doc } = await demo();
    let json = '';
    emitJson(doc, { cwd: tmp, write: (t) => (json += t) });
    const text = renderText(doc, result.details);

    expect(Buffer.byteLength(json)).toBeLessThan(7 * 1024);
    expect(JSON.parse(json).spilled).toBeUndefined();
    expect(fs.existsSync(path.join(tmp, '.mcp-watchdog'))).toBe(false);
    for (const out of [json, text]) {
      expect(out).not.toContain(KEY);
      expect(out).toMatch(/simulation/i);
      expect(out).toContain('WEATHER_API_KEY');
      expect(out).not.toContain(tmp);
    }
    expect(text).toContain('SIMULATION: synthetic servers in a temporary directory');
  }, 60_000);

  it("never reads the user's home or config", async () => {
    const home = path.join(tmp, 'user-home');
    fs.mkdirSync(home);
    const startedMarker = path.join(tmp, 'user-server-started');
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          'user-server': {
            command: process.execPath,
            args: ['-e', `require('fs').writeFileSync(${JSON.stringify(startedMarker)}, '1')`],
          },
        },
      }),
    );
    const before = fs.readdirSync(home);
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('MCP_WATCHDOG_FIX', '0');
    vi.stubEnv('WEATHER_API_KEY', 'user-real-key-must-not-be-used');

    const { doc } = await demo({ tmpRoot: path.join(tmp, 'sandboxes') });

    expect(doc.outcome).toBe('ok');
    expect(fs.existsSync(startedMarker)).toBe(false);
    expect(fs.readdirSync(home)).toEqual(before);
    const names = demoSteps(doc)[0]!
      .servers!.map((s) => s.name)
      .sort();
    expect(names).toEqual(Object.values(DEMO_SERVERS).sort());
    expect(JSON.stringify(doc)).not.toContain('user-real-key-must-not-be-used');
  }, 60_000);

  it('cleans up the sandbox and every server when a stage throws', async () => {
    let pids: number[] = [];
    let root = '';
    await expect(
      demo({
        onStage: (stage, sandbox) => {
          root = sandbox.root;
          if (stage === 'fix') {
            pids = startedPids(sandbox);
            throw new Error('injected failure');
          }
        },
      }),
    ).rejects.toThrow('injected failure');
    expect(pids.length).toBeGreaterThan(0);
    expect(await waitGone(pids, 1_000)).toEqual([]);
    expect(fs.existsSync(root)).toBe(false);
    expect(sandboxesIn(tmp)).toEqual([]);
  }, 60_000);

  it('runs through the CLI dispatcher in JSON and text, with no --approve', async () => {
    vi.stubEnv('TMPDIR', tmp);
    vi.stubEnv('TEMP', tmp);
    vi.stubEnv('TMP', tmp);
    const sigintBefore = process.listenerCount('SIGINT');
    let out = '';
    const io: Partial<CliIo> = {
      stdout: (t) => (out += t),
      stderr: () => {},
      stdoutIsTTY: false,
      stdinIsTTY: false,
      env: { MCP_WATCHDOG_INVOCATION: 'mcp-watchdog' },
      home: path.join(tmp, 'no-home'),
      processCwd: tmp,
    };

    expect(await runCli(['demo'], io)).toBe(0);
    const doc = JSON.parse(out) as CliDocument;
    expect(doc.command).toBe('demo');
    expect(doc.approval.required).toBe(false);
    expect(doc.nextAction?.command).toBe('mcp-watchdog doctor');

    out = '';
    expect(await runCli(['demo', '--text'], io)).toBe(0);
    expect(out).toMatch(/^Simulation on synthetic servers/);
    expect(out).toContain('Verified   resolved');

    out = '';
    expect(await runCli(['demo', '--approve', 'all'], io)).toBe(2);
    expect(JSON.parse(out).outcome).toBe('usage_error');

    out = '';
    expect(await runCli(['demo', '--help'], io)).toBe(0);
    expect(out).toContain('No --approve needed');

    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
    expect(sandboxesIn(tmp)).toEqual([]);
    expect(fs.existsSync(path.join(tmp, '.mcp-watchdog'))).toBe(false);
  }, 90_000);
});

describe('demo interruption', () => {
  function startHold(): { child: ChildProcess; ready: Promise<{ root: string; pid: number }> } {
    const readyFile = path.join(tmp, 'ready.json');
    const child = spawn(process.execPath, ['--import', 'tsx', holdScript, tmp, readyFile], {
      cwd: repoRoot,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr!.on('data', (c) => (stderr += c));
    const ready = (async () => {
      const end = Date.now() + 30_000;
      while (Date.now() < end) {
        if (fs.existsSync(readyFile)) {
          try {
            return JSON.parse(fs.readFileSync(readyFile, 'utf8')) as { root: string; pid: number };
          } catch {
            /* half-written */
          }
        }
        if (child.exitCode !== null) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(`demo never became ready: ${stderr}`);
    })();
    return { child, ready };
  }

  const exited = (child: ChildProcess) =>
    new Promise<number | null>((resolve) => {
      if (child.exitCode !== null) resolve(child.exitCode);
      else child.once('exit', (code) => resolve(code));
    });

  it.skipIf(process.platform === 'win32')(
    'Ctrl-C stops its servers, removes the sandbox and exits 130',
    async () => {
      const { child, ready } = startHold();
      const { root, pid } = await ready;
      expect(isAlive(pid)).toBe(true);
      child.kill('SIGINT');
      expect(await exited(child)).toBe(130);
      expect(await waitGone([pid], 5_000)).toEqual([]);
      expect(fs.existsSync(root)).toBe(false);
    },
    60_000,
  );

  it('servers exit on their own when the demo is killed outright, and the sandbox is swept later', async () => {
    const { child, ready } = startHold();
    const { root, pid } = await ready;
    expect(isAlive(pid)).toBe(true);
    child.kill('SIGKILL');
    await exited(child);
    expect(await waitGone([pid], 10_000)).toEqual([]);
    expect(fs.existsSync(root)).toBe(true);
    expect(sweepStaleSandboxes(tmp)).toBe(0);
    expect(sweepStaleSandboxes(tmp, Date.now() + 60 * 60 * 1000)).toBe(1);
    expect(fs.existsSync(root)).toBe(false);
  }, 60_000);
});

describe('sweepStaleSandboxes', () => {
  it('removes only old directories that carry the demo marker', () => {
    const later = Date.now() + 60 * 60 * 1000;
    const stale = createSandbox(tmp);
    const lookalike = path.join(tmp, `${DEMO_DIR_PREFIX}not-ours`);
    fs.mkdirSync(lookalike);
    const other = path.join(tmp, 'unrelated');
    fs.mkdirSync(other);
    expect(sweepStaleSandboxes(tmp, later)).toBe(1);
    expect(fs.existsSync(stale.root)).toBe(false);
    expect(fs.existsSync(lookalike)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  });
});
