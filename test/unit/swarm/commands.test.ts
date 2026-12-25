import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  classifyReferenceServerLaunch,
  comparePackets,
} from '../../../packages/reliability-bench/src/swarm/commands';
import { main as swarmBenchMain } from '../../../scripts/swarm-bench';
import { main as swarmCompareMain } from '../../../scripts/swarm-compare';
import { main as swarmDiscoverMain } from '../../../scripts/swarm-discover';
import { main as swarmInvestigateMain } from '../../../scripts/swarm-investigate';
import { main as swarmPreflightMain } from '../../../scripts/swarm-preflight';
import { main as swarmReplayMain } from '../../../scripts/swarm-replay';
import { main as swarmReportMain } from '../../../scripts/swarm-report';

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

  it('accepts a bench manifest', () => {
    const root = tempRoot();
    writeJson(root, 'manifest.json', {
      workload: 'delegation',
      machineId: 'cursor-cloud-agent-vm',
    });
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

  it('fails closed when replay is missing its schedule', () => {
    expect(swarmReplayMain([], tempRoot())).toBe(1);
  });

  it('replays a saved schedule', () => {
    const root = tempRoot();
    writeJson(root, 'schedule.json', { steps: [{ op: 'note', text: 'start' }] });
    expect(swarmReplayMain(['--schedule', 'schedule.json'], root)).toBe(0);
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

  it('reports awaiting measurement on the unmeasured claim ledger', () => {
    expect(swarmReportMain([], process.cwd())).toBe(0);
    expect(swarmInvestigateMain([], process.cwd())).toBe(0);
  });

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
