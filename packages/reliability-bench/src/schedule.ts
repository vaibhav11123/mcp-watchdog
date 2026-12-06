/**
 * Barrier-driven schedule recording — seed alone is not enough for third-party binaries.
 * Deterministic mode: explicit wait/release steps drive the race.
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
    if (this.signaled) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Barrier ${this.name} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.resolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  signal(): void {
    this.signaled = true;
    const rs = this.resolvers.splice(0);
    for (const r of rs) r();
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

  resetAll(): void {
    for (const b of this.map.values()) b.reset();
  }
}
