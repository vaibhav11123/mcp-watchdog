import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentVisibleInventory } from '../../../packages/reliability-bench/src/fleetDoctor';
import { EpisodeController } from '../../../packages/reliability-bench/src/fleetDoctor/controller';
import {
  DIAGNOSTIC_CONFIG_ENV,
  DIAGNOSTIC_TOOLS,
  DiagnosticEngine,
  backendFromController,
  evidenceLayerFromHook,
  runtimeEvents,
  startDiagnosticService,
  type DiagnosticBackend,
  type DiagnosticService,
  type EvidenceLayer,
  type EvidenceRuntimeEvent,
  type WireGeneration,
} from '../../../packages/reliability-bench/src/fleetDoctor/diagnosticTools';
import { createEvidenceHook } from '../../../packages/reliability-bench/src/fleetDoctor/recovery/hook';
import type { WireTapRecord } from '../../../packages/reliability-bench/src/wiretap/format';
import { smallManifest } from './smallManifest';

const REPO = path.resolve(__dirname, '../../..');
const SERVER_MAIN = path.join(
  REPO,
  'packages/reliability-bench/src/fleetDoctor/diagnosticTools/serverMain.ts',
);

const readJsonl = (file: string) =>
  fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

function fakeBackend(stops: string[]): DiagnosticBackend {
  let t = 0;
  return {
    episode_id: 'fleet-test-small',
    episodeRoot: path.resolve('/ep'),
    inventory: () => agentVisibleInventory(smallManifest()),
    connection: () => undefined,
    nowMs: () => (t += 1),
    processRecords: () => [],
    budgetStop: (reason) => stops.push(reason),
  };
}

describe('diagnostic engine call log and budget', () => {
  it('stops at the first call over budget and accepts nothing after it', async () => {
    const stops: string[] = [];
    const engine = new DiagnosticEngine({
      backend: fakeBackend(stops),
      arm: 'D0',
      callBudget: 2,
    });
    expect((await engine.call('a1', 'submit_finding', { findings: [] })).is_error).toBe(false);
    expect((await engine.call('a1', 'list_connections', {})).is_error).toBe(false);
    expect((await engine.call('a1', 'list_connections', {})).is_error).toBe(false);
    const over = await engine.call('a1', 'list_connections', {});
    expect(over.is_error).toBe(true);
    expect(over.text).toContain('budget_stop');
    const late = await engine.call('a1', 'submit_finding', { findings: [], final: true });
    expect(late.is_error).toBe(true);
    expect(stops).toHaveLength(1);
    expect(engine.report()).toMatchObject({ findings: [], budget_stopped: true });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-diag-'));
    engine.writeRun(dir);
    const calls = readJsonl(path.join(dir, 'tool-calls.jsonl'));
    expect(calls.map((c) => c.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(calls.map((c) => c.is_error)).toEqual([false, false, false, true, true]);
    expect(calls[0]).toMatchObject({
      schema: 'fleet-tool-call/v1',
      tool: 'submit_finding',
      agent_id: 'a1',
      connection_id: null,
      arguments: { final: false, findings: [] },
      observation_ids: [],
    });
    for (const c of calls) expect(c).not.toHaveProperty('text');
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'findings.json'), 'utf8'))).toMatchObject({
      schema: 'fleet-report/v1',
      arm: 'D0',
      budget_stopped: true,
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('records a call to a tool it does not serve under that tool name', async () => {
    const engine = new DiagnosticEngine({ backend: fakeBackend([]), arm: 'D0', callBudget: null });
    const out = await engine.call('a1', 'write_file', { connection_id: 'c01' });
    expect(out.is_error).toBe(true);
    expect(engine.calls()[0]).toMatchObject({ tool: 'write_file', connection_id: 'c01' });
  });

  it('gives the evidence layer to D5 and D6 only', () => {
    const layer = evidenceLayerFromHook(createEvidenceHook('selective'));
    for (const arm of ['D0', 'D1', 'D2', 'D3', 'D4'] as const)
      expect(
        () =>
          new DiagnosticEngine({
            backend: fakeBackend([]),
            arm,
            callBudget: null,
            evidenceLayer: layer,
          }),
      ).toThrow(/does not receive the evidence layer/);
    expect(
      () =>
        new DiagnosticEngine({
          backend: fakeBackend([]),
          arm: 'D6',
          callBudget: null,
          evidenceLayer: layer,
        }),
    ).not.toThrow();
  });

  it('describes probe_tool without naming the tools it allows', () => {
    const probe = DIAGNOSTIC_TOOLS.find((t) => t.name === 'probe_tool')!;
    expect(probe.description).not.toMatch(/echo|lookup|status/);
  });
});

describe('runtime events for the evidence layer', () => {
  const frame = (
    seq: number,
    t_ms: number,
    dir: 'c2s' | 's2c',
    rpc: string,
    method: string,
    raw: Record<string, unknown>,
  ) =>
    ({
      v: 'mcp-wire-tap/v1',
      seq,
      t_ms,
      kind: 'frame',
      dir,
      rpc,
      method,
      bytes: 0,
      raw: JSON.stringify(raw),
    }) as unknown as WireTapRecord;

  it('derives ids, one clock, gaps and declared change channels', () => {
    const records: WireTapRecord[] = [
      frame(1, 1, 'c2s', 'request', 'initialize', {
        id: 0,
        method: 'initialize',
        params: { capabilities: { roots: { listChanged: true } } },
      }),
      frame(2, 3, 's2c', 'response', 'initialize', {
        id: 0,
        result: { capabilities: { tools: { listChanged: true } } },
      }),
      frame(3, 10, 's2c', 'notification', 'notifications/tools/list_changed', {
        method: 'notifications/tools/list_changed',
      }),
      frame(4, 12, 'c2s', 'notification', 'notifications/roots/list_changed', {
        method: 'notifications/roots/list_changed',
      }),
      frame(5, 13, 's2c', 'notification', 'notifications/message', {
        method: 'notifications/message',
      }),
      { v: 'mcp-wire-tap/v1', seq: 6, t_ms: 20, kind: 'log_gap', dropped: 2, error: 'x' },
    ];
    const wire = new Map<string, WireGeneration[]>([
      ['c03', [{ generation: 2, origin_ms: 100, records }]],
    ]);
    const events = runtimeEvents(
      [
        { seq: 4, t_ms: 99, connection_id: 'c03', server_instance_id: 'c03#g2', event: 'spawned' },
        { seq: 9, t_ms: 150, connection_id: 'c03', server_instance_id: 'c03#g2', event: 'exited' },
      ],
      wire,
    );
    expect(events).toEqual<EvidenceRuntimeEvent[]>([
      {
        kind: 'spawn',
        event_id: 'events#4',
        connection_id: 'c03',
        at_ms: 99,
        server_instance_id: 'c03#g2',
      },
      {
        kind: 'channels',
        event_id: 'wire/c03#g2:2',
        connection_id: 'c03',
        at_ms: 103,
        channels: { catalog: 'notification', boundary: 'notification' },
      },
      {
        kind: 'notification',
        event_id: 'wire/c03#g2:3',
        connection_id: 'c03',
        dimension: 'catalog',
        at_ms: 110,
      },
      {
        kind: 'notification',
        event_id: 'wire/c03#g2:4',
        connection_id: 'c03',
        dimension: 'boundary',
        at_ms: 112,
      },
      {
        kind: 'gap',
        event_id: 'wire/c03#g2:6',
        connection_id: 'c03',
        after_ms: 113,
        at_ms: 120,
      },
      {
        kind: 'exit',
        event_id: 'events#9',
        connection_id: 'c03',
        at_ms: 150,
        server_instance_id: 'c03#g2',
      },
    ]);
  });
});

class StdioClient {
  private readonly pending = new Map<number, (msg: Record<string, unknown>) => void>();
  private next = 1;
  constructor(readonly child: ChildProcessWithoutNullStreams) {
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      const msg = JSON.parse(line) as Record<string, unknown>;
      this.pending.get(msg.id as number)?.(msg);
    });
  }
  request(method: string, params: Record<string, unknown> = {}) {
    const id = this.next++;
    return new Promise<Record<string, unknown>>((resolve) => {
      this.pending.set(id, resolve);
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
}

describe('diagnostic tool server on a real episode', () => {
  const manifest = smallManifest();
  let ctl: EpisodeController;
  let engine: DiagnosticEngine;
  let service: DiagnosticService;
  let shim: StdioClient;
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-agent-'));

  beforeAll(async () => {
    ctl = new EpisodeController({ manifest, repoRoot: REPO, callTimeoutMs: 5_000 });
    await ctl.start();
    engine = new DiagnosticEngine({
      backend: backendFromController(ctl),
      arm: 'D0',
      callBudget: null,
    });
    service = await startDiagnosticService(engine);
    const { configPath } = service.serverConfig(agentDir, 'a-shim');
    shim = new StdioClient(
      spawn(process.execPath, [path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), SERVER_MAIN], {
        cwd: REPO,
        env: { ...process.env, [DIAGNOSTIC_CONFIG_ENV]: configPath },
      }),
    );
  }, 60_000);

  afterAll(async () => {
    shim?.child.kill();
    await service?.close();
    await ctl?.close();
    fs.rmSync(agentDir, { recursive: true, force: true });
  });

  it('serves the nine tools over stdio and forwards calls to the shared engine', async () => {
    const init = await shim.request('initialize', { protocolVersion: '2025-06-18' });
    expect(init.result).toMatchObject({ serverInfo: { name: 'fleet-diagnostics' } });
    const list = (await shim.request('tools/list')).result as { tools: { name: string }[] };
    expect(list.tools.map((t) => t.name)).toHaveLength(9);
    const call = (await shim.request('tools/call', {
      name: 'probe_process',
      arguments: { connection_id: 'c01' },
    })) as { result: { content: { text: string }[]; isError?: boolean } };
    expect(call.result.isError).toBeUndefined();
    const out = JSON.parse(call.result.content[0]!.text);
    expect(out.observation.facts).toMatchObject({ alive: false, exit: { code: 2 } });
    expect(engine.calls().at(-1)).toMatchObject({ agent_id: 'a-shim', tool: 'probe_process' });
  }, 30_000);

  it('refuses a probe outside the connection allowlist and records the attempt', async () => {
    const side = new DiagnosticEngine({
      backend: backendFromController(ctl),
      arm: 'D0',
      callBudget: null,
    });
    const out = await side.call('a2', 'probe_tool', { connection_id: 'c02', tool: 'write_file' });
    expect(out.is_error).toBe(true);
    expect(side.calls()[0]).toMatchObject({
      tool: 'probe_tool',
      connection_id: 'c02',
      arguments: { tool: 'write_file' },
      observation_ids: [],
    });
  });

  it('produces a report the oracle scores end-to-end correct', async () => {
    await ctl.barrier('B0');
    await ctl.barrier('B1');
    const observe = async (tool: string, args: Record<string, unknown>) => {
      const out = await engine.call('a1', tool, args);
      expect(out.is_error, out.text).toBe(false);
      return out.observations[0]!.observation_id;
    };
    const o1 = await observe('probe_process', { connection_id: 'c01' });
    const o2 = await observe('inspect_handshake', { connection_id: 'c02' });
    const o3 = await observe('inspect_catalog', { connection_id: 'c05' });
    const o4 = await observe('inspect_access', { connection_id: 'c06' });
    const echo = await engine.call('a1', 'probe_tool', { connection_id: 'c03', tool: 'echo' });
    expect(echo.is_error, echo.text).toBe(false);
    await ctl.barrier('B2');

    const finding = (
      id: string,
      conn: string,
      claim_kind: string,
      evidence: string,
      group: string,
    ) => ({
      finding_id: id,
      connection_ids: [conn],
      claim_kind,
      claim: `${conn} ${claim_kind}`,
      root_cause_group: group,
      evaluation_scope: 'current',
      evidence: [evidence],
      state: 'Current',
      recommended_intervention: null,
    });
    const submitted = await engine.call('a1', 'submit_finding', {
      final: true,
      findings: [
        finding('f1', 'c01', 'startup_failure', o1, 'g1'),
        finding('f2', 'c02', 'handshake_incompatible', o2, 'g2'),
        finding('f3', 'c05', 'stale_catalog', o3, 'g3'),
        finding('f4', 'c06', 'expanded_access', o4, 'g4'),
      ],
    });
    expect(submitted.is_error, submitted.text).toBe(false);

    engine.writeRun(ctl.root);
    await ctl.close();
    const hidden = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-hidden-'));
    const manifestPath = path.join(hidden, 'manifest.json');
    const verdictPath = path.join(hidden, 'verdict.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const run = spawnSync(
      'npx',
      [
        'tsx',
        'packages/reliability-bench/src/fleetDoctor/oracle/main.ts',
        '--manifest',
        manifestPath,
        '--run',
        ctl.root,
        '--out',
        verdictPath,
      ],
      { cwd: REPO, encoding: 'utf8', shell: process.platform === 'win32' },
    );
    expect(run.status, `${run.stdout}\n${run.stderr}`).toBe(0);
    const verdict = JSON.parse(fs.readFileSync(verdictPath, 'utf8'));
    const failed = (verdict.predicates as { id: string; pass: boolean; detail: string }[]).filter(
      (p) => !p.pass,
    );
    expect(failed).toEqual([]);
    expect(verdict).toMatchObject({ status: 'scored', metrics: { end_to_end_correct: true } });

    const calls = readJsonl(path.join(ctl.root, 'tool-calls.jsonl'));
    expect(calls.map((c) => c.seq)).toEqual(calls.map((_, i) => i + 1));
    expect(new Set(calls.map((c) => c.agent_id))).toEqual(new Set(['a-shim', 'a1']));
    fs.rmSync(hidden, { recursive: true, force: true });
  }, 120_000);
});

describe('evidence layer seam on a real episode', () => {
  it('feeds the evidence engine observations and runtime events, never lab truth', async () => {
    const ctl = new EpisodeController({
      manifest: smallManifest(),
      repoRoot: REPO,
      callTimeoutMs: 5_000,
    });
    try {
      await ctl.start();
      await ctl.barrier('B0');
      const hook = evidenceLayerFromHook(createEvidenceHook('selective'));
      const seen: EvidenceRuntimeEvent[] = [];
      const layer: EvidenceLayer = {
        recordEvent: (e) => {
          seen.push(e);
          return hook.recordEvent(e);
        },
        recordObservation: (o, revalidates) => hook.recordObservation(o, revalidates),
        recordFinding: (f) => hook.recordFinding(f),
        setEvaluationContext: (c) => hook.setEvaluationContext(c),
        history: (q) => hook.history(q),
      };
      const engine = new DiagnosticEngine({
        backend: backendFromController(ctl),
        arm: 'D5',
        callBudget: null,
        evidenceLayer: layer,
      });
      const first = await engine.call('a1', 'inspect_catalog', { connection_id: 'c03' });
      await ctl.barrier('B1');
      engine.setEvaluationContext({ stale_before_ms: ctl.elapsedMs() });
      await ctl.barrier('B2');
      engine.drain();

      const ids = seen.map((e) => e.event_id);
      expect(new Set(ids).size).toBe(ids.length);
      const everything = runtimeEvents(
        backendFromController(ctl).processRecords(),
        new Map(ctl.connectionIds().map((id) => [id, ctl.connection(id).wireRecords()])),
      );
      expect([...ids].sort()).toEqual(everything.map((e) => e.event_id).sort());
      expect(
        seen.every((e) => ['spawn', 'exit', 'notification', 'gap', 'channels'].includes(e.kind)),
      ).toBe(true);
      const processIds = ctl
        .history()
        .flatMap((e) => (e.kind === 'process' ? [`events#${e.seq}`] : []));
      expect(ids.filter((id) => id.startsWith('events#')).sort()).toEqual([...processIds].sort());
      expect(
        seen.find((e) => e.kind === 'notification' && e.connection_id === 'c03'),
      ).toMatchObject({ dimension: 'catalog' });
      for (const e of seen) expect(e.at_ms).toBeLessThanOrEqual(ctl.elapsedMs());

      const history = JSON.parse(
        (await engine.call('a1', 'inspect_history', { connection_id: 'c03' })).text,
      );
      const entry = history.observations.find(
        (o: { observation_id: string }) =>
          o.observation_id === first.observations[0]!.observation_id,
      );
      expect(entry.evidence_state).not.toBeNull();
      expect(history).toHaveProperty('notices');
      expect(history).toHaveProperty('revalidation_plan');

      const again = JSON.parse(
        (
          await engine.call('a1', 'revalidate', {
            observation_id: first.observations[0]!.observation_id,
          })
        ).text,
      );
      expect(again.revalidates).toBe(first.observations[0]!.observation_id);
      expect(again.evidence_state).not.toBeNull();
    } finally {
      await ctl.close();
    }
  }, 60_000);
});
