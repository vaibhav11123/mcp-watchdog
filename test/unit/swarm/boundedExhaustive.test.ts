import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkContractHistory } from '../../../packages/reliability-bench/src/swarm/historyChecker';
import { scoreWorkerIsolation } from '../../../packages/reliability-bench/src/swarm/oracles';
import { ProcessTree } from '../../../packages/reliability-bench/src/swarm/processIdentity';
import {
  BarrierSet,
  replaySchedule,
  type ScheduleStep,
} from '../../../packages/reliability-bench/src/schedule';

const RESULT_PATH = path.resolve(
  __dirname,
  '../../../reports/swarm-study/factory/bounded-exhaustive.json',
);

interface Violation {
  bound: string;
  detail: string;
}

function writeResult(violations: Violation[], statesChecked: number): void {
  fs.mkdirSync(path.dirname(RESULT_PATH), { recursive: true });
  fs.writeFileSync(
    RESULT_PATH,
    `${JSON.stringify(
      {
        violations: violations.length,
        workers: [1, 2, 3],
        maxScheduleLength: 6,
        processes: 2,
        pidReuse: true,
        injectedFaults: 1,
        statesChecked,
        counterexample: violations[0] ?? null,
      },
      null,
      2,
    )}\n`,
  );
}

describe('swarm bounded exhaustive', () => {
  it('enumerates the frozen bounds and writes violations 0 or a counterexample', async () => {
    const violations: Violation[] = [];
    let statesChecked = 0;

    for (const workers of [1, 2, 3]) {
      for (const sharing of ['private', 'shared'] as const) {
        statesChecked += 1;
        const writes = Array.from({ length: workers }, (_, index) => ({
          workerId: `w${index + 1}`,
          key: sharing === 'shared' ? 'shared' : `k${index + 1}`,
          value: `v${index + 1}`,
        }));
        const reads = writes.map((write, index) => ({
          workerId: `w${((index + 1) % workers) + 1}`,
          key: write.key,
          value: sharing === 'shared' ? write.value : null,
        }));
        const scored = scoreWorkerIsolation({ sharing, writes, reads });
        if (sharing === 'shared' && scored.applied !== 'sharing') {
          violations.push({
            bound: 'workers',
            detail: `shared ${workers} not recorded as sharing`,
          });
        }
        if (sharing === 'private' && scored.verdict !== 'PASS') {
          violations.push({
            bound: 'workers',
            detail: `private ${workers} scored ${scored.verdict}`,
          });
        }
      }
    }

    const tree = new ProcessTree();
    tree.spawn({ workerId: 'w1', pid: 21, startId: 'a', ppid: 1 });
    tree.spawn({ workerId: 'w2', pid: 22, startId: 'b', ppid: 1 });
    statesChecked += 1;
    tree.exit({ pid: 21, startId: 'a' });
    tree.spawn({ workerId: 'w3', pid: 21, startId: 'c', ppid: 1 });
    statesChecked += 1;
    if (
      tree.ownerOf({ pid: 21, startId: 'a' }) !== 'w1' ||
      tree.ownerOf({ pid: 21, startId: 'c' }) !== 'w3'
    ) {
      violations.push({ bound: 'pid-reuse', detail: 'reused PID collapsed two identities' });
    }

    const alphabet: ScheduleStep[] = [
      { op: 'signal', barrier: 'ready' },
      { op: 'wait', barrier: 'ready' },
      { op: 'note', text: 'tick' },
    ];
    const schedules: ScheduleStep[][] = [[]];
    for (let length = 1; length <= 6; length += 1) {
      const previous = schedules.filter((row) => row.length === length - 1);
      for (const row of previous) {
        for (const step of alphabet) {
          schedules.push([...row, step]);
        }
      }
    }
    for (const steps of schedules) {
      statesChecked += 1;
      const result = await replaySchedule(
        {
          seed: 1,
          scenario: 'bounded',
          client: 'control',
          steps,
          startedAt: new Date(0).toISOString(),
        },
        new BarrierSet(),
        { stepTimeoutMs: 5 },
      );
      if (result.ok && result.stepsRun + result.notesSkipped !== steps.length) {
        violations.push({
          bound: 'schedule',
          detail: `schedule length ${steps.length} skipped steps`,
        });
        break;
      }
      if (!result.ok && result.timedOutBarrier === undefined) {
        violations.push({
          bound: 'schedule',
          detail: `schedule length ${steps.length} failed without a timeout`,
        });
        break;
      }
    }

    const detected = checkContractHistory({
      fault: 'stale_catalog',
      events: [
        { type: 'reach', name: 'catalog_refresh' },
        { type: 'trigger', name: 'stale_overwrite' },
        { type: 'observe', listedTools: ['gamma'], exposedTools: ['gamma', 'stale'] },
      ],
    });
    statesChecked += 1;
    if (!detected.reach || !detected.trigger || !detected.detect) {
      violations.push({
        bound: 'injected-fault',
        detail: 'injected stale catalog was not detected',
      });
    }

    writeResult(violations, statesChecked);
    expect(violations).toEqual([]);
    expect(JSON.parse(fs.readFileSync(RESULT_PATH, 'utf8')).violations).toBe(0);
  }, 60_000);
});
