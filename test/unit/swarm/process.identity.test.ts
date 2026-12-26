import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ProcessTree,
  attributeEvent,
  defaultSamplerKind,
  identityKey,
  readLinuxProcess,
  sampleLinuxTree,
} from '../../../packages/reliability-bench/src/swarm/processIdentity';

const MODULE_PATH = path.resolve(
  __dirname,
  '../../../packages/reliability-bench/src/swarm/processIdentity.ts',
);

describe('swarm process identity', () => {
  it('treats identity as PID plus start identity', () => {
    const left = { pid: 4242, startId: '100:1' };
    const right = { pid: 4242, startId: '200:2' };
    expect(identityKey(left)).toBe('4242:100:1');
    expect(identityKey(left)).not.toBe(identityKey(right));
    expect(attributeEvent({ pid: 4242, startId: '100:1' }, left)).toBe(true);
    expect(attributeEvent({ pid: 4242, startId: '200:2' }, left)).toBe(false);
  });

  it('does not attribute a reused PID after exit to the original worker', () => {
    const tree = new ProcessTree();
    tree.spawn({
      workerId: 'worker-a',
      pid: 4242,
      startId: '100:1',
      ppid: 1,
    });
    tree.exit({ pid: 4242, startId: '100:1' });
    tree.spawn({
      workerId: 'worker-b',
      pid: 4242,
      startId: '200:2',
      ppid: 1,
    });

    expect(tree.ownerOf({ pid: 4242, startId: '100:1' })).toBe('worker-a');
    expect(tree.ownerOf({ pid: 4242, startId: '200:2' })).toBe('worker-b');
    expect(tree.ownerOfPidOnly(4242)).toBeNull();
    expect(
      tree.lifecycle().some((event) => event.type === 'exit' && event.startId === '100:1'),
    ).toBe(true);
  });

  it('keeps a reparented descendant in the original worker tree', () => {
    const tree = new ProcessTree();
    tree.spawn({
      workerId: 'worker-a',
      pid: 100,
      startId: '10:1',
      ppid: 1,
    });
    tree.spawn({
      workerId: 'worker-a',
      pid: 101,
      startId: '11:2',
      ppid: 100,
      parentStartId: '10:1',
    });
    tree.exit({ pid: 100, startId: '10:1' });
    tree.reparent({ pid: 101, startId: '11:2', ppid: 1 });

    const owned = tree.ownedBy('worker-a');
    expect(owned.map((row) => identityKey(row)).sort()).toEqual(['100:10:1', '101:11:2']);
    expect(tree.ownerOf({ pid: 101, startId: '11:2' })).toBe('worker-a');
    expect(tree.recordOf({ pid: 101, startId: '11:2' })?.ppid).toBe(1);
    expect(tree.recordOf({ pid: 101, startId: '11:2' })?.reparented).toBe(true);
  });

  it('records MCP transcripts, worker identity, and lifecycle events', () => {
    const tree = new ProcessTree();
    tree.spawn({
      workerId: 'worker-a',
      pid: 100,
      startId: '10:1',
      ppid: 1,
    });
    tree.recordMcp({
      workerId: 'worker-a',
      pid: 100,
      startId: '10:1',
      method: 'tools/list',
    });
    tree.exit({ pid: 100, startId: '10:1' });

    expect(tree.transcripts()).toEqual([
      {
        workerId: 'worker-a',
        pid: 100,
        startId: '10:1',
        method: 'tools/list',
      },
    ]);
    expect(tree.lifecycle().map((event) => event.type)).toEqual(['spawn', 'mcp', 'exit']);
    expect(tree.lifecycle()[0]?.workerId).toBe('worker-a');
  });

  it.runIf(process.platform === 'linux')('uses the Linux sampler as the default path', () => {
    expect(defaultSamplerKind()).toBe('linux');
    const self = readLinuxProcess(process.pid);
    expect(self).not.toBeNull();
    expect(self?.pid).toBe(process.pid);
    expect(self?.startId).toMatch(/^\d+:\d+$/);
    const sampled = sampleLinuxTree(process.pid);
    expect(sampled.some((row) => row.pid === process.pid && row.startId === self?.startId)).toBe(
      true,
    );
  });

  it('keeps the instrumentation importable without the vscode module', () => {
    const source = fs.readFileSync(MODULE_PATH, 'utf8');
    expect(source).not.toMatch(/from ['"]vscode['"]/);
    expect(source).not.toMatch(/require\(['"]vscode['"]\)/);
  });
});
