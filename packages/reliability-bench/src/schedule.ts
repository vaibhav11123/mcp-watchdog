/**
 * Barrier-driven schedule recording + independent replay.
 * Seed alone is not enough for third-party binaries.
 */

export type ScheduleStep =
  | { op: 'wait'; barrier: string; atMs?: number }
  | { op: 'signal'; barrier: string; atMs?: number }
  | { op: 'note'; text: string; atMs?: number };

export interface RecordedSchedule {
  seed: number;
  scenario: string;
  client: string;
  steps: ScheduleStep[];
  startedAt: string;
  finishedAt?: string;
}

export type BarrierWaitResult = 'signaled' | 'timeout';

export class ScheduleRecorder {
  readonly steps: ScheduleStep[] = [];
  private readonly t0 = Date.now();

  constructor(
    readonly seed: number,
    readonly scenario: string,
    readonly client: string,
  ) {}

  private now(): number {
    return Date.now() - this.t0;
  }

  wait(barrier: string): void {
    this.steps.push({ op: 'wait', barrier, atMs: this.now() });
  }

  signal(barrier: string): void {
    this.steps.push({ op: 'signal', barrier, atMs: this.now() });
  }

  note(text: string): void {
    this.steps.push({ op: 'note', text, atMs: this.now() });
  }

  finish(): RecordedSchedule {
    return {
      seed: this.seed,
      scenario: this.scenario,
      client: this.client,
      steps: [...this.steps],
      startedAt: new Date(this.t0).toISOString(),
      finishedAt: new Date().toISOString(),
    };
  }
}

/** Controllable barrier: waiters block until signal (or timeout). */
export class Barrier {
  private resolvers: Array<() => void> = [];
  private signaled = false;

  constructor(readonly name: string) {}

  async wait(timeoutMs = 30_000): Promise<void> {
    const result = await this.waitOutcome(timeoutMs);
    if (result === 'timeout') {
      throw new Error(`Barrier ${this.name} timed out after ${timeoutMs}ms`);
    }
  }

  async waitOutcome(timeoutMs = 30_000): Promise<BarrierWaitResult> {
    if (this.signaled) return 'signaled';
    return await new Promise<BarrierWaitResult>((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.resolvers.indexOf(onSignal);
        if (idx >= 0) this.resolvers.splice(idx, 1);
        resolve('timeout');
      }, timeoutMs);
      const onSignal = (): void => {
        clearTimeout(timer);
        resolve('signaled');
      };
      this.resolvers.push(onSignal);
    });
  }

  signal(): void {
    this.signaled = true;
    const rs = this.resolvers.splice(0);
    for (const r of rs) r();
  }

  isSignaled(): boolean {
    return this.signaled;
  }

  reset(): void {
    this.signaled = false;
    this.resolvers = [];
  }
}

export class BarrierSet {
  private readonly map = new Map<string, Barrier>();

  get(name: string): Barrier {
    let b = this.map.get(name);
    if (!b) {
      b = new Barrier(name);
      this.map.set(name, b);
    }
    return b;
  }

  signal(name: string): void {
    this.get(name).signal();
  }

  async wait(name: string, timeoutMs?: number): Promise<void> {
    await this.get(name).wait(timeoutMs);
  }

  async waitOutcome(name: string, timeoutMs?: number): Promise<BarrierWaitResult> {
    return this.get(name).waitOutcome(timeoutMs);
  }

  resetAll(): void {
    for (const b of this.map.values()) b.reset();
  }
}

export interface ScheduleReplayResult {
  ok: boolean;
  stepsRun: number;
  timedOutBarrier?: string;
  notesSkipped: number;
}

/**
 * Independently execute a saved schedule against a live BarrierSet.
 * Notes are skipped. Wait timeouts classify as failed replay (not silent pass).
 */
export async function replaySchedule(
  schedule: RecordedSchedule,
  barriers: BarrierSet,
  opts?: { stepTimeoutMs?: number },
): Promise<ScheduleReplayResult> {
  const stepTimeoutMs = opts?.stepTimeoutMs ?? 5_000;
  let notesSkipped = 0;
  let stepsRun = 0;

  for (const step of schedule.steps) {
    if (step.op === 'note') {
      notesSkipped += 1;
      continue;
    }
    stepsRun += 1;
    if (step.op === 'wait') {
      const outcome = await barriers.waitOutcome(step.barrier, stepTimeoutMs);
      if (outcome === 'timeout') {
        return { ok: false, stepsRun, timedOutBarrier: step.barrier, notesSkipped };
      }
    } else if (step.op === 'signal') {
      barriers.signal(step.barrier);
    }
  }

  return { ok: true, stepsRun, notesSkipped };
}
