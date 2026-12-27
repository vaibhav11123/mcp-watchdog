import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SYNTHETIC_SERVER_FILE, SYNTHETIC_SERVER_SOURCE } from './syntheticServer';

export const DEMO_DIR_PREFIX = 'mcp-watchdog-demo-';
const MARKER_FILE = '.mcp-watchdog-demo';
/**
 * A demo takes seconds and its servers exit within five minutes; a sandbox this old was
 * left by a demo that was killed outright.
 */
const STALE_AFTER_MS = 15 * 60 * 1000;

/** The demo's temporary directory: a project with its own .mcp.json, an empty home, the servers. */
export interface DemoSandbox {
  readonly root: string;
  readonly project: string;
  readonly home: string;
  readonly pidsDir: string;
  readonly serverScript: string;
}

export interface CleanupReport {
  /** Synthetic server processes that ran during the demo. */
  readonly processesStarted: number;
  /** Still running after the demo and stopped by cleanup. */
  readonly processesStopped: number;
  /** Still running after cleanup (always 0 unless the OS refused to stop one). */
  readonly processesLeftRunning: number;
  readonly tempDirRemoved: boolean;
}

export function createSandbox(tmpRoot = os.tmpdir()): DemoSandbox {
  fs.mkdirSync(tmpRoot, { recursive: true });
  const root = fs.mkdtempSync(path.join(tmpRoot, DEMO_DIR_PREFIX));
  const sandbox: DemoSandbox = {
    root,
    project: path.join(root, 'project'),
    home: path.join(root, 'home'),
    pidsDir: path.join(root, 'pids'),
    serverScript: path.join(root, 'servers', SYNTHETIC_SERVER_FILE),
  };
  fs.writeFileSync(path.join(root, MARKER_FILE), `${process.pid}\n`);
  for (const dir of [sandbox.project, sandbox.home, sandbox.pidsDir]) fs.mkdirSync(dir);
  fs.mkdirSync(path.dirname(sandbox.serverScript));
  fs.writeFileSync(sandbox.serverScript, SYNTHETIC_SERVER_SOURCE);
  return sandbox;
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Pids the synthetic servers wrote when they started. */
export function startedPids(sandbox: DemoSandbox): number[] {
  let files: string[];
  try {
    files = fs.readdirSync(sandbox.pidsDir);
  } catch {
    return [];
  }
  const pids = files
    .map((f) => /-(\d+)\.pid$/.exec(f)?.[1])
    .filter((p): p is string => p !== undefined)
    .map(Number)
    .filter((p) => Number.isInteger(p) && p > 0 && p !== process.pid);
  return [...new Set(pids)];
}

function kill(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

function removeDir(dir: string): boolean {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    /* reported below */
  }
  return !fs.existsSync(dir);
}

/**
 * Waits briefly for the servers to exit on their own (Watchdog closes each probe's
 * connection), stops any that did not, then deletes the sandbox.
 */
export async function cleanupSandbox(sandbox: DemoSandbox, waitMs = 3_000): Promise<CleanupReport> {
  const pids = startedPids(sandbox);
  const deadline = Date.now() + waitMs;
  while (pids.some(isAlive) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const survivors = pids.filter(isAlive);
  for (const pid of survivors) kill(pid);
  const killDeadline = Date.now() + 2_000;
  while (survivors.some(isAlive) && Date.now() < killDeadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  return {
    processesStarted: pids.length,
    processesStopped: survivors.length,
    processesLeftRunning: pids.filter(isAlive).length,
    tempDirRemoved: removeDir(sandbox.root),
  };
}

/** For signal handlers, where nothing async runs: stop every server now and delete the sandbox. */
export function cleanupSandboxSync(sandbox: DemoSandbox): void {
  for (const pid of startedPids(sandbox)) kill(pid);
  removeDir(sandbox.root);
}

/**
 * Deletes sandboxes left behind by demos that were killed outright (no signal handler
 * runs then). Only directories this demo created, with its marker file, and only old ones.
 */
export function sweepStaleSandboxes(tmpRoot = os.tmpdir(), nowMs = Date.now()): number {
  let removed = 0;
  let entries: string[];
  try {
    entries = fs.readdirSync(tmpRoot);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!name.startsWith(DEMO_DIR_PREFIX)) continue;
    const dir = path.join(tmpRoot, name);
    try {
      const marker = fs.statSync(path.join(dir, MARKER_FILE));
      if (nowMs - marker.mtimeMs < STALE_AFTER_MS) continue;
    } catch {
      continue;
    }
    // No kill here: its servers exited on their own long ago, and an old pid may be reused.
    if (removeDir(dir)) removed++;
  }
  return removed;
}
