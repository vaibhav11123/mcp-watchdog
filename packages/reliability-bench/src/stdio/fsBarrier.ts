/**
 * Filesystem side-channel for barrier coordination with stdio MCP.
 * Stdio owns stdin/stdout; runner and aggregator rendezvous via a barrier dir.
 */

import fs from 'node:fs';
import path from 'node:path';

export const FS_BARRIER = {
  listStarted: 'list_started',
  list2Started: 'list2_started',
  register: 'register',
  registerDelta: 'register_delta',
  removeBeta: 'remove_beta',
  releaseHold: 'list_hold_release',
  releaseHold2: 'list2_hold_release',
  holdList2: 'hold_list2',
  registeredAck: 'registered_ack',
  deltaRegisteredAck: 'delta_registered_ack',
  removedBetaAck: 'removed_beta_ack',
} as const;

export function barrierPath(dir: string, name: string): string {
  return path.join(dir, name);
}

export function touchBarrier(dir: string, name: string, body = '1'): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(barrierPath(dir, name), body, 'utf8');
}

export function clearBarrier(dir: string, name: string): void {
  try {
    fs.unlinkSync(barrierPath(dir, name));
  } catch {
    /* ignore */
  }
}

export function barrierExists(dir: string, name: string): boolean {
  return fs.existsSync(barrierPath(dir, name));
}

export async function waitForBarrier(
  dir: string,
  name: string,
  timeoutMs = 30_000,
  pollMs = 25,
): Promise<'signaled' | 'timeout'> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (barrierExists(dir, name)) return 'signaled';
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return 'timeout';
}

export function resetBarrierDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of Object.values(FS_BARRIER)) {
    clearBarrier(dir, name);
  }
  try {
    fs.unlinkSync(path.join(dir, 'events.jsonl'));
  } catch {
    /* ignore */
  }
}
