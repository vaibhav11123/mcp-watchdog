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
  releasedAck: 'list_hold_released_ack',
  released2Ack: 'list2_hold_released_ack',
  holdTimedOut: 'list_hold_timed_out',
  heldListReturned: 'held_list_returned',
  heldList2Returned: 'held_list2_returned',
  holdClaim: 'hold_claim',
} as const;

/** Shared fixture truth across every aggregator process spawned for one barrier dir. */
export const SHARED_CATALOG_FILE = 'catalog.json';

export interface SharedCatalog {
  version: number;
  tools: string[];
}

export function readSharedCatalog(dir: string): SharedCatalog | null {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(dir, SHARED_CATALOG_FILE), 'utf8'),
    ) as SharedCatalog;
    if (typeof parsed.version !== 'number' || !Array.isArray(parsed.tools)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function writeSharedCatalog(dir: string, catalog: SharedCatalog): void {
  const tmp = path.join(dir, `${SHARED_CATALOG_FILE}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(catalog), 'utf8');
  fs.renameSync(tmp, path.join(dir, SHARED_CATALOG_FILE));
}

/** Atomically consume a barrier so exactly one process acts on it. */
export function claimBarrier(dir: string, name: string): boolean {
  try {
    fs.renameSync(barrierPath(dir, name), barrierPath(dir, `${name}.claimed.${process.pid}`));
    return true;
  } catch {
    return false;
  }
}

/** Create-exclusive marker; true only for the first caller across processes. */
export function claimOnce(dir: string, name: string): boolean {
  try {
    fs.writeFileSync(barrierPath(dir, name), String(process.pid), { encoding: 'utf8', flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

export function readEvents(dir: string): Record<string, unknown>[] {
  try {
    return fs
      .readFileSync(path.join(dir, 'events.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
}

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
  for (const entry of fs.readdirSync(dir)) {
    if (entry.includes('.claimed.')) clearBarrier(dir, entry);
  }
  for (const file of ['events.jsonl', SHARED_CATALOG_FILE]) {
    try {
      fs.unlinkSync(path.join(dir, file));
    } catch {
      /* ignore */
    }
  }
}
