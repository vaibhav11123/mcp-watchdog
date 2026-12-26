/**
 * CPU-token pool for gate commands. Importable without the vscode module.
 *
 * Tasks that name the same lock run one at a time in the order they were
 * added (they share build outputs such as `dist/`); lock holders also get the
 * first free tokens so the longest serial lane starts as early as possible.
 * Every other task runs as soon as its `after` tasks have settled and enough
 * tokens are free. With one token the pool runs tasks strictly in the order
 * they were added.
 *
 * An `exclusive` task (a measurement) is a barrier that holds every token: it
 * starts once every task added before it (and its `after` tasks) has settled,
 * and tasks added after it start once it has settled, except those it names
 * in `after`.
 */

export interface PoolTask<T> {
  id: string;
  /** Tokens held while running; clamped to the pool size. */
  cpu?: number;
  lock?: string;
  /** Ids of tasks that must settle (pass or fail) first. */
  after?: string[];
  /** Runs alone on the whole pool. */
  exclusive?: boolean;
  run: () => Promise<T>;
}

interface Entry<T> {
  task: PoolTask<T>;
  order: number;
  state: 'queued' | 'running' | 'done';
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

export class TaskPool<T> {
  private readonly entries: Entry<T>[] = [];
  private readonly byId = new Map<string, Entry<T>>();
  private free: number;
  private readonly held = new Set<string>();

  constructor(readonly size: number) {
    this.size = Math.max(1, Math.floor(size));
    this.free = this.size;
  }

  /** Queues the task; the returned promise settles with its result. */
  add(task: PoolTask<T>): Promise<T> {
    if (this.byId.has(task.id)) {
      throw new Error(`duplicate pool task id: ${task.id}`);
    }
    const promise = new Promise<T>((resolve, reject) => {
      const entry: Entry<T> = {
        task,
        order: this.entries.length,
        state: 'queued',
        resolve,
        reject,
      };
      this.entries.push(entry);
      this.byId.set(task.id, entry);
    });
    queueMicrotask(() => this.pump());
    return promise;
  }

  private cost(entry: Entry<T>): number {
    if (entry.task.exclusive) {
      return this.size;
    }
    return Math.min(this.size, Math.max(1, Math.floor(entry.task.cpu ?? 1)));
  }

  private ready(entry: Entry<T>): boolean {
    if (this.size === 1) {
      return this.entries.every((other) => other.order >= entry.order || other.state === 'done');
    }
    const deps = entry.task.after ?? [];
    if (deps.some((id) => this.byId.get(id) && this.byId.get(id)!.state !== 'done')) {
      return false;
    }
    if (entry.task.exclusive) {
      if (this.entries.some((other) => other.order < entry.order && other.state !== 'done')) {
        return false;
      }
    } else if (
      this.entries.some(
        (other) =>
          other.task.exclusive &&
          other.order < entry.order &&
          other.state !== 'done' &&
          !(other.task.after ?? []).includes(entry.task.id),
      )
    ) {
      return false;
    }
    const lock = entry.task.lock;
    if (lock === undefined) {
      return true;
    }
    if (this.held.has(lock)) {
      return false;
    }
    return !this.entries.some(
      (other) => other.task.lock === lock && other.state === 'queued' && other.order < entry.order,
    );
  }

  private pump(): void {
    const queued = this.entries
      .filter((entry) => entry.state === 'queued')
      .sort((a, b) => {
        const lane = Number(b.task.lock !== undefined) - Number(a.task.lock !== undefined);
        return lane !== 0 ? lane : a.order - b.order;
      });
    for (const entry of queued) {
      if (!this.ready(entry)) {
        continue;
      }
      const cost = this.cost(entry);
      if (cost > this.free) {
        if (entry.task.lock !== undefined) {
          return;
        }
        continue;
      }
      this.start(entry, cost);
    }
  }

  private start(entry: Entry<T>, cost: number): void {
    entry.state = 'running';
    this.free -= cost;
    const lock = entry.task.lock;
    if (lock !== undefined) {
      this.held.add(lock);
    }
    const settle = (): void => {
      entry.state = 'done';
      this.free += cost;
      if (lock !== undefined) {
        this.held.delete(lock);
      }
      this.pump();
    };
    let running: Promise<T>;
    try {
      running = entry.task.run();
    } catch (err) {
      running = Promise.reject(err);
    }
    running.then(
      (value) => {
        settle();
        entry.resolve(value);
      },
      (err: unknown) => {
        settle();
        entry.reject(err);
      },
    );
  }
}
