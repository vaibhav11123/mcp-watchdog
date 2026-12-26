/**
 * Real machine identity for swarm packets. Importable without the vscode module.
 *
 * `machineId` in older packets is a constant label, so it cannot tell two
 * machines apart. A packet that lacks a recorded identity is `unproven`,
 * never the same machine as anything.
 *
 * VMs restored from one snapshot share /etc/machine-id and boot_id, so an
 * equal identity proves the same image and kernel boot lineage, not the
 * same VM instance. `btime` moves forward whenever the VM is paused, because
 * it is wall time minus monotonic time; it is context, not identity.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

export const UNPROVEN = 'unproven' as const;

export const IDENTITY_FIELDS = [
  'machineIdSha256',
  'bootId',
  'hostname',
  'cpuModel',
  'vcpuCount',
] as const;

export interface MachineIdentity {
  machineIdSha256: string;
  bootId: string;
  hostname: string;
  cpuModel: string;
  vcpuCount: number;
}

export interface MachineIdentityRecord extends MachineIdentity {
  capturedAt: string;
  btimeAtCaptureMs: number;
  uptimeSeconds: number;
}

export type RecordedIdentity = MachineIdentity | typeof UNPROVEN;

export type IdentityRelation = 'same' | 'different' | typeof UNPROVEN;

function readTrimmed(file: string): string {
  return fs.readFileSync(file, 'utf8').trim();
}

function cpuModel(): string {
  const cpus = os.cpus();
  const fromOs = cpus[0]?.model?.trim();
  if (fromOs) {
    return fromOs;
  }
  const match = /^model name\s*:\s*(.+)$/m.exec(readTrimmed('/proc/cpuinfo'));
  if (!match) {
    throw new Error('CPU model is unreadable');
  }
  return match[1]!.trim();
}

export function readMachineIdentity(): MachineIdentityRecord {
  const machineId = readTrimmed('/etc/machine-id');
  const bootId = readTrimmed('/proc/sys/kernel/random/boot_id');
  if (machineId === '' || bootId === '') {
    throw new Error('machine-id or boot_id is empty');
  }
  const uptimeSeconds = Number(readTrimmed('/proc/uptime').split(/\s+/)[0]);
  if (!Number.isFinite(uptimeSeconds)) {
    throw new Error('/proc/uptime is unreadable');
  }
  const now = Date.now();
  return {
    machineIdSha256: createHash('sha256').update(machineId).digest('hex'),
    bootId,
    hostname: os.hostname(),
    cpuModel: cpuModel(),
    vcpuCount: os.cpus().length,
    capturedAt: new Date(now).toISOString(),
    btimeAtCaptureMs: Math.round(now - uptimeSeconds * 1000),
    uptimeSeconds,
  };
}

export function isMachineIdentity(value: unknown): value is MachineIdentity {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const row = value as Record<string, unknown>;
  return (
    typeof row.machineIdSha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(row.machineIdSha256) &&
    typeof row.bootId === 'string' &&
    row.bootId !== '' &&
    typeof row.hostname === 'string' &&
    row.hostname !== '' &&
    typeof row.cpuModel === 'string' &&
    row.cpuModel !== '' &&
    typeof row.vcpuCount === 'number' &&
    Number.isInteger(row.vcpuCount) &&
    row.vcpuCount > 0
  );
}

export function identityOf(value: unknown): MachineIdentity {
  if (!isMachineIdentity(value)) {
    throw new Error('machine identity is missing or incomplete');
  }
  const row = value as unknown as Record<string, unknown>;
  return Object.fromEntries(
    IDENTITY_FIELDS.map((field) => [field, row[field]]),
  ) as unknown as MachineIdentity;
}

export function compareIdentities(left: unknown, right: unknown): IdentityRelation {
  if (!isMachineIdentity(left) || !isMachineIdentity(right)) {
    return UNPROVEN;
  }
  return IDENTITY_FIELDS.every((field) => left[field] === right[field]) ? 'same' : 'different';
}

/**
 * Proven identities are all the same, and none is missing. A series with an
 * unproven member is `unproven`; one with two different proven members is
 * `different`.
 */
export function seriesRelation(values: readonly unknown[]): IdentityRelation {
  const proven = values.filter(isMachineIdentity);
  for (const value of proven) {
    if (compareIdentities(proven[0], value) === 'different') {
      return 'different';
    }
  }
  if (proven.length === 0 || proven.length !== values.length) {
    return UNPROVEN;
  }
  return 'same';
}

/** Boot time implied by a `<starttime>:<seq>` startId observed at `observedAtMs`. */
export function impliedBootMs(startId: string, observedAtMs: number, clockTicks = 100): number {
  const jiffies = Number(startId.split(':')[0]);
  if (!Number.isFinite(jiffies)) {
    throw new Error(`startId ${startId} is unreadable`);
  }
  return observedAtMs - (jiffies * 1000) / clockTicks;
}
