import { describe, expect, it } from 'vitest';
import { TaskPool } from '../../../packages/reliability-bench/src/swarm/scheduler';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

/** Runs `tasks` on a pool and records start/end order and peak token use. */
async function trace(
  size: number,
  tasks: Array<{ id: string; cpu?: number; lock?: string; after?: string[]; ms?: number }>,
): Promise<{ events: string[]; peak: number }> {
  const pool = new TaskPool<string>(size);
  const events: string[] = [];
  let inUse = 0;
  let peak = 0;
  await Promise.all(
    tasks.map((task) =>
      pool.add({
        ...task,
        run: async () => {
          const cost = Math.min(size, task.cpu ?? 1);
          inUse += cost;
          peak = Math.max(peak, inUse);
          events.push(`start:${task.id}`);
          await new Promise((done) => setTimeout(done, task.ms ?? 5));
          events.push(`end:${task.id}`);
          inUse -= cost;
          return task.id;
        },
      }),
    ),
  );
  return { events, peak };
}

describe('TaskPool', () => {
  it('runs strictly in insertion order with one token, ignoring dependencies', async () => {
    const { events } = await trace(1, [
      { id: 'a', after: ['c'] },
      { id: 'b', lock: 'x' },
      { id: 'c', cpu: 4 },
    ]);
    expect(events).toEqual(['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
  });

  it('never holds more tokens than the pool has', async () => {
    const { peak } = await trace(
      3,
      Array.from({ length: 12 }, (_, i) => ({ id: `t${i}`, cpu: 1 + (i % 3) })),
    );
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });

  it('runs tasks sharing a lock one at a time, in insertion order', async () => {
    const { events } = await trace(4, [
      { id: 'free1', ms: 20 },
      { id: 'unit', lock: 'dist', ms: 10 },
      { id: 'build', lock: 'dist', ms: 10 },
      { id: 'host', lock: 'dist', ms: 10 },
      { id: 'free2', ms: 20 },
    ]);
    const lane = events.filter((event) => /unit|build|host/.test(event));
    expect(lane).toEqual([
      'start:unit',
      'end:unit',
      'start:build',
      'end:build',
      'start:host',
      'end:host',
    ]);
    expect(events.indexOf('start:free2')).toBeLessThan(events.indexOf('end:unit'));
  });

  it('starts a task only after the tasks it names have settled', async () => {
    const { events } = await trace(4, [
      { id: 'reader', after: ['suite'] },
      { id: 'suite', lock: 'dist', ms: 20 },
    ]);
    expect(events.indexOf('start:reader')).toBeGreaterThan(events.indexOf('end:suite'));
  });

  it('frees tokens and the lock when a task rejects', async () => {
    const pool = new TaskPool<string>(1);
    const failing = pool.add({
      id: 'boom',
      lock: 'dist',
      run: () => Promise.reject(new Error('boom')),
    });
    const next = pool.add({ id: 'next', lock: 'dist', run: async () => 'ran' });
    await expect(failing).rejects.toThrow('boom');
    await expect(next).resolves.toBe('ran');
  });

  it('gives lock holders the first free tokens', async () => {
    const gate = deferred();
    const pool = new TaskPool<string>(2);
    const order: string[] = [];
    const blocker = pool.add({
      id: 'blocker',
      run: async () => {
        await gate.promise;
        return 'blocker';
      },
    });
    await new Promise((done) => setTimeout(done, 0));
    const small = pool.add({ id: 'small', run: async () => (order.push('small'), 'small') });
    const lane = pool.add({
      id: 'lane',
      cpu: 2,
      lock: 'dist',
      run: async () => (order.push('lane'), 'lane'),
    });
    await new Promise((done) => setTimeout(done, 5));
    expect(order).toEqual([]);
    gate.resolve();
    await Promise.all([blocker, small, lane]);
    expect(order).toEqual(['lane', 'small']);
  });

  it('drains running tasks before an exclusive task and runs nothing beside it', async () => {
    const pool = new TaskPool<string>(4);
    const events: string[] = [];
    let running = 0;
    let crowded = false;
    const task = (id: string, ms: number, exclusive = false) =>
      pool.add({
        id,
        exclusive,
        run: async () => {
          running += 1;
          if (exclusive && running > 1) {
            crowded = true;
          }
          events.push(`start:${id}`);
          await new Promise((done) => setTimeout(done, ms));
          events.push(`end:${id}`);
          running -= 1;
          if (exclusive) {
            crowded ||= running > 0;
          }
          return id;
        },
      });
    await Promise.all([task('before', 30), task('measure', 20, true), task('after', 5)]);
    expect(crowded).toBe(false);
    expect(events).toEqual([
      'start:before',
      'end:before',
      'start:measure',
      'end:measure',
      'start:after',
      'end:after',
    ]);
  });

  it('lets an exclusive task wait for later tasks it names, holding back the rest', async () => {
    const pool = new TaskPool<string>(2);
    const order: string[] = [];
    await Promise.all([
      pool.add({
        id: 'measure',
        exclusive: true,
        after: ['setup'],
        run: async () => (order.push('measure'), 'measure'),
      }),
      pool.add({ id: 'setup', run: async () => (order.push('setup'), 'setup') }),
      pool.add({ id: 'later', run: async () => (order.push('later'), 'later') }),
    ]);
    expect(order).toEqual(['setup', 'measure', 'later']);
  });
});
