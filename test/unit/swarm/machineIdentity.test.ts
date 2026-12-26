import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateGate, type GateSpec } from '../../../packages/reliability-bench/src/swarm/gate';
import {
  compareIdentities,
  identityOf,
  impliedBootMs,
  readMachineIdentity,
  seriesRelation,
} from '../../../packages/reliability-bench/src/swarm/machineIdentity';

const A = {
  machineIdSha256: 'a'.repeat(64),
  bootId: 'boot-a',
  hostname: 'cursor',
  cpuModel: 'Intel(R) Xeon(R) Processor',
  vcpuCount: 4,
};

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('machine identity', () => {
  it('compares every identity field and never calls an unproven identity the same', () => {
    expect(compareIdentities(A, { ...A })).toBe('same');
    for (const field of Object.keys(A) as Array<keyof typeof A>) {
      const other = { ...A, [field]: field === 'vcpuCount' ? 8 : `${String(A[field])}-x` };
      const expected = field === 'machineIdSha256' ? 'unproven' : 'different';
      expect(compareIdentities(A, other)).toBe(expected);
    }
    expect(compareIdentities(A, 'unproven')).toBe('unproven');
    expect(compareIdentities(undefined, A)).toBe('unproven');
    expect(compareIdentities({ ...A, bootId: '' }, A)).toBe('unproven');
  });

  it('judges a series: mixed when proven identities differ, unproven when any is missing', () => {
    expect(seriesRelation([A, { ...A }])).toBe('same');
    expect(seriesRelation([A, { ...A, bootId: 'boot-b' }])).toBe('different');
    expect(seriesRelation([A, 'unproven'])).toBe('unproven');
    expect(seriesRelation([A, { ...A, hostname: 'other' }, 'unproven'])).toBe('different');
    expect(seriesRelation([])).toBe('unproven');
  });

  it('derives boot time from a startId and its observation time', () => {
    expect(impliedBootMs('2604536:2', 1798276931150)).toBe(1798250885790);
    expect(() => impliedBootMs('bad', 0)).toThrow(/unreadable/);
  });

  it('keeps only the comparison fields', () => {
    expect(identityOf({ ...A, capturedAt: 'now', uptimeSeconds: 1 })).toEqual(A);
    expect(() => identityOf('unproven')).toThrow(/missing/);
  });

  it.runIf(process.platform === 'linux' && fs.existsSync('/etc/machine-id'))(
    'reads a hashed machine-id, boot_id, hostname, CPU model, and vCPU count',
    () => {
      const identity = readMachineIdentity();
      const raw = fs.readFileSync('/etc/machine-id', 'utf8').trim();
      expect(identity.machineIdSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(identity)).not.toContain(raw);
      expect(identity.bootId).toBe(
        fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
      );
      expect(identity.vcpuCount).toBe(os.cpus().length);
      expect(compareIdentities(identity, readMachineIdentity())).toBe('same');
    },
  );
});

function gateRoot(identity: unknown, claims: Record<string, unknown> = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-same-machine-'));
  temps.push(root);
  const spec: GateSpec = {
    version: 1,
    requiredIds: ['S'],
    excludeFromAll: [],
    forbiddenScoreboardStatuses: [],
    scoreboardPath: 'scoreboard.json',
    gateDir: 'gates',
    gates: {
      S: {
        predecessors: [],
        predicates: [
          {
            name: 'same',
            kind: 'sameMachine',
            paths: ['packet.json'],
            field: 'machineIdentity',
            claimRoots: ['claims'],
          },
        ],
      },
    },
  };
  const specPath = path.join(root, 'reports', 'swarm-study', 'factory', 'gates.json');
  fs.mkdirSync(path.dirname(specPath), { recursive: true });
  fs.writeFileSync(specPath, JSON.stringify(spec));
  if (identity !== undefined) {
    fs.writeFileSync(path.join(root, 'packet.json'), JSON.stringify({ machineIdentity: identity }));
  }
  for (const [rel, value] of Object.entries(claims)) {
    const abs = path.join(root, 'claims', rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, JSON.stringify(value));
  }
  return root;
}

describe('sameMachine gate predicate', () => {
  const linux = process.platform === 'linux' && fs.existsSync('/etc/machine-id');

  it.runIf(linux)('passes when the recorded identity is this machine', async () => {
    const root = gateRoot(readMachineIdentity());
    expect((await evaluateGate('S', { repoRoot: root, writeResults: false })).exitCode).toBe(0);
  });

  it.runIf(linux)(
    'fails closed on another machine, an unproven identity, or no packet',
    async () => {
      for (const identity of [
        { ...readMachineIdentity(), bootId: 'another-boot' },
        'unproven',
        undefined,
      ]) {
        const result = await evaluateGate('S', {
          repoRoot: gateRoot(identity),
          writeResults: false,
        });
        expect(result.exitCode).toBe(1);
        expect(result.failingReasons.join('\n')).toMatch(/different machine|unproven|missing/);
      }
    },
  );

  it.runIf(linux)('sweeps every file under claimRoots that claims the same machine', async () => {
    const live = readMachineIdentity();
    const ok = gateRoot(live, {
      'runs/a/packet.json': { machineIdentity: live, sameMachineClaimed: true },
      'runs/b/packet.json': { machineIdentity: 'unproven', sameMachineClaimed: false },
    });
    expect((await evaluateGate('S', { repoRoot: ok, writeResults: false })).exitCode).toBe(0);
    for (const claim of [
      { machineIdentity: 'unproven', sameMachineClaimed: true },
      { machineIdentity: { ...live, bootId: 'another-boot' } },
    ]) {
      const root = gateRoot(live, { 'runs/c/packet.json': claim });
      const result = await evaluateGate('S', { repoRoot: root, writeResults: false });
      expect(result.exitCode).toBe(1);
      expect(result.failingReasons.join('\n')).toMatch(/claims\/runs\/c\/packet\.json/);
    }
  });
});
