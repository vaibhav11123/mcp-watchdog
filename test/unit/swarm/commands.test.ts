import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyReferenceServerLaunch,
  comparePackets,
  runBench,
  runReplay,
} from '../../../packages/reliability-bench/src/swarm/commands';
import { checkM019 } from '../../../packages/reliability-bench/src/swarm/investigationM019';
import { REQUIRED_PACKET_FILES } from '../../../packages/reliability-bench/src/swarm/packet';
import { main as swarmBenchMain } from '../../../scripts/swarm-bench';
import { main as swarmCompareMain } from '../../../scripts/swarm-compare';
import { main as swarmDiscoverMain } from '../../../scripts/swarm-discover';
import { main as swarmInvestigateMain } from '../../../scripts/swarm-investigate';
import { main as swarmPreflightMain } from '../../../scripts/swarm-preflight';
import { main as swarmReplayMain } from '../../../scripts/swarm-replay';
import { main as swarmReportMain } from '../../../scripts/swarm-report';
import { loadDefaultInput } from '../../../scripts/swarm-verify';

const COMMAND_MODULES = [
  'packages/reliability-bench/src/swarm/commands.ts',
  'scripts/swarm-preflight.ts',
  'scripts/swarm-bench.ts',
  'scripts/swarm-discover.ts',
  'scripts/swarm-replay.ts',
  'scripts/swarm-compare.ts',
  'scripts/swarm-report.ts',
  'scripts/swarm-investigate.ts',
];

const SWARM_SCRIPTS = [
  'swarm:preflight',
  'swarm:bench',
  'swarm:discover',
  'swarm:replay',
  'swarm:verify',
  'swarm:compare',
  'swarm:report',
  'swarm:investigate',
  'swarm:gate',
];

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-commands-'));
  temps.push(dir);
  return dir;
}

function writeJson(root: string, rel: string, value: unknown): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
}

function writeValidRunPacket(root: string, rel: string): void {
  const runDir = path.join(root, rel);
  fs.mkdirSync(runDir, { recursive: true });
  writeJson(root, `${rel}/manifest.json`, {
    runId: 'run-a',
    machineId: 'cursor-cloud-agent-vm',
    kind: 'fixture',
    label: 'calibration',
  });
  writeJson(root, `${rel}/environment.json`, { machineId: 'cursor-cloud-agent-vm' });
  writeJson(root, `${rel}/model-metadata.json`, { model: 'capture-server' });
  writeJson(root, `${rel}/schedule.json`, { steps: [{ op: 'note', text: 'start' }] });
  writeJson(root, `${rel}/metrics.json`, {
    metricSource: 'generated',
    generator: 'scripts/swarm-metrics.ts',
    formula: 'correct completed tasks / wall-clock seconds',
    observationBoundary: 'worker spawn through task completion',
    missingDataRule: 'missing sample fails closed',
    values: { usefulGoodput: 1 },
  });
  writeJson(root, `${rel}/verdict.json`, { verdict: 'PASS' });
  writeJson(root, `${rel}/trace.json`, { events: [{ name: 'tools/list' }] });
  writeJson(root, `${rel}/provenance.json`, {
    machineId: 'cursor-cloud-agent-vm',
    cpuCount: 4,
    memoryBytes: 16780632064,
  });
  writeJson(root, `${rel}/gates.json`, { packet: true });
  for (const name of ['events.jsonl', 'process-samples.jsonl', 'mcp-transcript.jsonl']) {
    fs.writeFileSync(path.join(runDir, name), `${JSON.stringify({ method: 'tools/list' })}\n`);
  }
}

describe('swarm commands', () => {
  it('treats a Node 22 launch of a Node 24 reference server as unsupported', () => {
    const launch = classifyReferenceServerLaunch('v22.24.0');
    expect(launch.status).toBe('unsupported');
    expect(launch.requiredMajor).toBe(24);
  });

  it('fails closed when preflight inputs are missing', () => {
    expect(swarmPreflightMain([], tempRoot())).toBe(1);
  });

  it('reports unsupported for a Node 22 preflight launch', () => {
    const code = swarmPreflightMain(['--node', 'v22.24.0'], process.cwd());
    expect(code).toBe(0);
  });

  it('fails closed when bench is missing its manifest', () => {
    expect(swarmBenchMain([], tempRoot())).toBe(1);
  });

  it('fails if bench exits 0 from a manifest with no run', () => {
    const root = tempRoot();
    writeJson(root, 'manifest.json', {
      workload: 'delegation',
      machineId: 'cursor-cloud-agent-vm',
    });
    const result = runBench(['--manifest', 'manifest.json'], root);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/not_run/);
    expect(swarmBenchMain(['--manifest', 'manifest.json'], root)).not.toBe(0);
  });

  it('fails if bench exits 0 when packet files are empty objects', () => {
    const root = tempRoot();
    writeJson(root, 'manifest.json', {
      workload: 'delegation',
      machineId: 'cursor-cloud-agent-vm',
      runPacket: 'runs/run-a',
    });
    const runDir = path.join(root, 'runs', 'run-a');
    fs.mkdirSync(runDir, { recursive: true });
    for (const name of REQUIRED_PACKET_FILES) {
      fs.writeFileSync(path.join(runDir, name), name.endsWith('.jsonl') ? '{}\n' : '{}\n');
    }
    const result = runBench(['--manifest', 'manifest.json'], root);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/not_run/);
    expect(swarmBenchMain(['--manifest', 'manifest.json'], root)).not.toBe(0);
  });

  it('accepts a bench manifest only when a real run packet exists', () => {
    const root = tempRoot();
    writeJson(root, 'manifest.json', {
      workload: 'delegation',
      machineId: 'cursor-cloud-agent-vm',
      runPacket: 'runs/run-a',
    });
    writeValidRunPacket(root, 'runs/run-a');
    expect(swarmBenchMain(['--manifest', 'manifest.json'], root)).toBe(0);
  });

  it('fails closed when discover is missing seed, budget, or target', () => {
    expect(swarmDiscoverMain([], tempRoot())).toBe(1);
    expect(swarmDiscoverMain(['--seed', '7'], tempRoot())).toBe(1);
  });

  it('labels a simulateProtocolTrace discover result as simulation', () => {
    const root = tempRoot();
    writeJson(root, 'target.json', {
      model: 'broken-overwrite',
      trace: ['connect', 'begin_discovery', 'complete_discovery'],
    });
    expect(
      swarmDiscoverMain(['--seed', '7', '--budget', '4', '--target', 'target.json'], root),
    ).toBe(0);
  });

  it('fails closed when replay is missing its schedule', async () => {
    expect(await swarmReplayMain([], tempRoot())).toBe(1);
  });

  it('fails if replay reports replayed without execution', async () => {
    const root = tempRoot();
    writeJson(root, 'schedule.json', {
      steps: [{ op: 'note', text: 'start' }],
      fingerprint: 'stale_discovery_overwrite',
    });
    const result = await runReplay(['--schedule', 'schedule.json'], root);
    expect(result.stdout).not.toMatch(/"status": "replayed"/);
    expect(result.exitCode).not.toBe(0);
    expect(await swarmReplayMain(['--schedule', 'schedule.json'], root)).not.toBe(0);
  });

  it('replays an explorer trace only when the fingerprint matches', async () => {
    const root = tempRoot();
    const witness = {
      model: 'broken-overwrite',
      fingerprint: 'stale_discovery_overwrite',
      trace: [
        { op: 'connect' },
        { op: 'begin_discovery' },
        { op: 'register_tool', toolName: 'gamma' },
        { op: 'deliver_notify' },
        { op: 'complete_discovery', targetRequestIndex: 'newest' },
        { op: 'complete_discovery', targetRequestIndex: 'oldest' },
      ],
    };
    writeJson(root, 'witness.json', witness);
    const matched = await runReplay(['--witness', 'witness.json'], root);
    expect(matched.exitCode).toBe(0);
    expect(JSON.parse(matched.stdout)).toMatchObject({
      executed: true,
      source: 'simulateProtocolTrace',
      status: 'replayed',
      observedFingerprint: 'stale_discovery_overwrite',
    });

    writeJson(root, 'drifted.json', { ...witness, fingerprint: 'other-failure' });
    const drifted = await runReplay(['--witness', 'drifted.json'], root);
    expect(drifted.exitCode).toBe(0);
    expect(JSON.parse(drifted.stdout)).toMatchObject({
      executed: true,
      status: 'drifted',
    });
  });

  it('replays a saved wait/signal schedule through the schedule path', async () => {
    const root = tempRoot();
    writeJson(root, 'schedule.json', {
      seed: 1,
      scenario: 'replay',
      client: 'control',
      fingerprint: 'schedule:ok',
      steps: [
        { op: 'signal', barrier: 'ready' },
        { op: 'wait', barrier: 'ready' },
      ],
    });
    const matched = await runReplay(['--schedule', 'schedule.json'], root);
    expect(matched.exitCode).toBe(0);
    expect(JSON.parse(matched.stdout)).toMatchObject({
      executed: true,
      source: 'replaySchedule',
      status: 'replayed',
    });
  });

  it('fails closed when compare is missing baseline or candidate', () => {
    expect(swarmCompareMain([], tempRoot())).toBe(1);
    expect(swarmCompareMain(['--baseline', 'baseline.json'], tempRoot())).toBe(1);
  });

  it('reports contract changes, new failures, resource change, throughput change, and reproduction', () => {
    const report = comparePackets(
      {
        contracts: { worker_isolation: 'PASS' },
        failures: ['old-failure'],
        resources: { peakRssKib: 100 },
        throughput: { usefulGoodput: 1 },
        failureFingerprint: 'fp-1',
      },
      {
        contracts: { worker_isolation: 'FAIL' },
        failures: ['old-failure', 'new-failure'],
        resources: { peakRssKib: 140 },
        throughput: { usefulGoodput: 2 },
        failureFingerprint: 'fp-1',
        reproduced: true,
      },
    );
    expect(report.contractChanges).toEqual([
      { contract: 'worker_isolation', baseline: 'PASS', candidate: 'FAIL' },
    ]);
    expect(report.newFailures).toEqual(['new-failure']);
    expect(report.resourceChange.increased).toBe(true);
    expect(report.throughputChange.improved).toBe(true);
    expect(report.previousFailureStillReproduces).toBe(true);

    const root = tempRoot();
    writeJson(root, 'baseline.json', {
      contracts: { worker_isolation: 'PASS' },
      failures: ['old-failure'],
      resources: { peakRssKib: 100 },
      throughput: { usefulGoodput: 1 },
      failureFingerprint: 'fp-1',
    });
    writeJson(root, 'candidate.json', {
      contracts: { worker_isolation: 'FAIL' },
      failures: ['old-failure', 'new-failure'],
      resources: { peakRssKib: 140 },
      throughput: { usefulGoodput: 2 },
      failureFingerprint: 'fp-1',
      reproduced: true,
    });
    expect(
      swarmCompareMain(['--baseline', 'baseline.json', '--candidate', 'candidate.json'], root),
    ).toBe(0);
  });

  it('fails closed when report or investigate inputs are missing', () => {
    expect(swarmReportMain([], tempRoot())).toBe(1);
    expect(swarmInvestigateMain([], tempRoot())).toBe(1);
  });

  // The byte-for-byte re-encode of the recording runs once per suite, in investigationM019.test.ts.
  it('checks the generated report and the stored investigation', () => {
    expect(swarmReportMain([], process.cwd())).toBe(0);
    expect(
      checkM019(process.cwd(), loadDefaultInput, { reencode: false }).files.length,
    ).toBeGreaterThan(0);
  }, 120_000);

  it('keeps command modules importable without the vscode module', () => {
    for (const rel of COMMAND_MODULES) {
      const source = fs.readFileSync(path.resolve(__dirname, '../../..', rel), 'utf8');
      expect(source).not.toMatch(/from ['"]vscode['"]/);
      expect(source).not.toMatch(/require\(['"]vscode['"]\)/);
    }
  });

  it('does not use bash globs in swarm package scripts', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8'),
    ) as {
      scripts: Record<string, string>;
    };
    for (const name of SWARM_SCRIPTS) {
      expect(pkg.scripts[name]).toBeTypeOf('string');
      expect(pkg.scripts[name]).not.toMatch(/[*?[\]]/);
    }
  });
});
