import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { describeFailure, execBounded } from '../../../packages/reliability-bench/src/swarm/exec';
import { evaluateGate, type GateSpec } from '../../../packages/reliability-bench/src/swarm/gate';

const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-exec-'));
  temps.push(dir);
  return dir;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(check: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

const node = process.execPath;

describe('execBounded', () => {
  it('returns exit status and stdout', async () => {
    const result = await execBounded([node, '-e', 'console.log("hi"); process.exit(3)'], {
      cwd: os.tmpdir(),
    });
    expect(result.status).toBe(3);
    expect(result.stdout.trim()).toBe('hi');
    expect(result.timedOut).toBe(false);
  });

  it('reports a missing binary as a start failure', async () => {
    const result = await execBounded(['definitely-not-a-binary-9f3a'], { cwd: os.tmpdir() });
    expect(result.status).not.toBe(0);
    expect(describeFailure(result, 1000)).toMatch(/failed to start|exited/);
  });

  it.runIf(process.platform !== 'win32')(
    'kills the whole process tree on timeout',
    async () => {
      const dir = tempDir();
      const pidFile = path.join(dir, 'grandchild.pid');
      const script = [
        'const { spawn } = require("child_process");',
        'const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });',
        `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
        'setTimeout(() => {}, 60000);',
      ].join('\n');
      const result = await execBounded([node, '-e', script], { cwd: dir, timeoutMs: 500 });
      expect(result.timedOut).toBe(true);
      expect(describeFailure(result, 500)).toBe('command timed out after 500 ms');
      const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
      expect(await waitUntil(() => !alive(grandchild), 3000)).toBe(true);
    },
    15_000,
  );

  it('stops a running command when the signal aborts', async () => {
    const controller = new AbortController();
    const running = execBounded([node, '-e', 'setTimeout(() => {}, 60000)'], {
      cwd: os.tmpdir(),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 200);
    const result = await running;
    expect(result.aborted).toBe(true);
    expect(result.durationMs).toBeLessThan(10_000);
  }, 15_000);
});

describe('swarm gate command bounds', () => {
  function spec(timeoutMs: number): GateSpec {
    return {
      version: 1,
      requiredIds: ['G000'],
      excludeFromAll: [],
      forbiddenScoreboardStatuses: [],
      scoreboardPath: 'scoreboard.json',
      gateDir: 'gates',
      gates: {
        G000: {
          predecessors: [],
          predicates: [
            {
              name: 'hangs',
              kind: 'command',
              argv: [node, '-e', 'setTimeout(() => {}, 60000)'],
              timeoutMs,
            },
          ],
        },
      },
    };
  }

  it('fails closed when a command exceeds its timeout', async () => {
    const result = await evaluateGate('G000', { repoRoot: tempDir() }, spec(300));
    expect(result.exitCode).toBe(1);
    expect(result.failingReasons).toEqual(['command timed out after 300 ms']);
  }, 15_000);

  it('fails closed when the run is cancelled', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    const result = await evaluateGate(
      'G000',
      { repoRoot: tempDir(), signal: controller.signal },
      spec(60_000),
    );
    expect(result.exitCode).toBe(1);
    expect(result.failingReasons).toEqual(['command cancelled']);
  }, 15_000);
});
