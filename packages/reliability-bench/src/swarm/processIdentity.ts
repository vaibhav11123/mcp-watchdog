/**
 * Swarm process identity and Linux sampler. Importable without the vscode module.
 * Identity is PID plus start identity. A reused PID is a new process.
 * Reparented descendants stay in the owned tree until exit or declared retention.
 */

import fs from 'node:fs';
import path from 'node:path';

export interface ProcessIdentity {
  pid: number;
  startId: string;
}

export interface LinuxProcessSample extends ProcessIdentity {
  ppid: number;
  comm: string;
}

export type LifecycleType = 'spawn' | 'exit' | 'reparent' | 'mcp';

export interface LifecycleEvent {
  type: LifecycleType;
  workerId: string;
  pid: number;
  startId: string;
  ppid?: number;
  method?: string;
}

export interface McpTranscriptEvent {
  workerId: string;
  pid: number;
  startId: string;
  method: string;
}

export interface OwnedProcess extends ProcessIdentity {
  workerId: string;
  ppid: number;
  alive: boolean;
  reparented: boolean;
}

interface SpawnInput {
  workerId: string;
  pid: number;
  startId: string;
  ppid: number;
  parentStartId?: string;
}

const spawnCounters = new Map<string, number>();
let spawnSeq = 0;

export function identityKey(identity: ProcessIdentity): string {
  return `${identity.pid}:${identity.startId}`;
}

export function attributeEvent(event: ProcessIdentity, identity: ProcessIdentity): boolean {
  return event.pid === identity.pid && event.startId === identity.startId;
}

export function defaultSamplerKind(): 'linux' {
  return 'linux';
}

function parseStat(stat: string): { pid: number; comm: string; ppid: number; starttime: string } {
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  if (open < 0 || close < 0 || close <= open) {
    throw new Error('unreadable /proc stat');
  }
  const pid = Number(stat.slice(0, open).trim());
  const comm = stat.slice(open + 1, close);
  const rest = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  const ppid = Number(rest[1]);
  const starttime = rest[19];
  if (!Number.isInteger(pid) || !Number.isInteger(ppid) || starttime === undefined) {
    throw new Error('unreadable /proc stat fields');
  }
  return { pid, comm, ppid, starttime };
}

function startIdFor(pid: number, starttime: string): string {
  const key = `${pid}:${starttime}`;
  let counter = spawnCounters.get(key);
  if (counter === undefined) {
    spawnSeq += 1;
    counter = spawnSeq;
    spawnCounters.set(key, counter);
  }
  return `${starttime}:${counter}`;
}

export function readLinuxProcess(pid: number): LinuxProcessSample | null {
  const statPath = path.join('/proc', String(pid), 'stat');
  try {
    const parsed = parseStat(fs.readFileSync(statPath, 'utf8'));
    return {
      pid: parsed.pid,
      ppid: parsed.ppid,
      comm: parsed.comm,
      startId: startIdFor(parsed.pid, parsed.starttime),
    };
  } catch {
    return null;
  }
}

function listLinuxPids(): number[] {
  try {
    return fs
      .readdirSync('/proc')
      .filter((name) => /^\d+$/.test(name))
      .map((name) => Number(name));
  } catch {
    return [];
  }
}

export function sampleLinuxTree(rootPid: number): LinuxProcessSample[] {
  const samples = new Map<number, LinuxProcessSample>();
  for (const pid of listLinuxPids()) {
    const sample = readLinuxProcess(pid);
    if (sample !== null) {
      samples.set(pid, sample);
    }
  }
  const owned = new Set<number>([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const sample of samples.values()) {
      if (!owned.has(sample.pid) && owned.has(sample.ppid)) {
        owned.add(sample.pid);
        changed = true;
      }
    }
  }
  return [...owned]
    .map((pid) => samples.get(pid))
    .filter((sample): sample is LinuxProcessSample => sample !== undefined);
}

export class ProcessTree {
  private readonly records = new Map<string, OwnedProcess>();
  private readonly events: LifecycleEvent[] = [];
  private readonly mcp: McpTranscriptEvent[] = [];

  spawn(input: SpawnInput): OwnedProcess {
    const key = identityKey(input);
    if (this.records.has(key)) {
      throw new Error(`process identity already recorded: ${key}`);
    }
    const liveSamePid = [...this.records.values()].find(
      (row) => row.pid === input.pid && row.alive,
    );
    if (liveSamePid !== undefined) {
      throw new Error(`pid ${input.pid} is still owned by a live identity`);
    }
    const record: OwnedProcess = {
      workerId: input.workerId,
      pid: input.pid,
      startId: input.startId,
      ppid: input.ppid,
      alive: true,
      reparented: false,
    };
    this.records.set(key, record);
    this.events.push({
      type: 'spawn',
      workerId: input.workerId,
      pid: input.pid,
      startId: input.startId,
      ppid: input.ppid,
    });
    return record;
  }

  exit(identity: ProcessIdentity): void {
    const record = this.require(identity);
    record.alive = false;
    this.events.push({
      type: 'exit',
      workerId: record.workerId,
      pid: record.pid,
      startId: record.startId,
    });
  }

  reparent(input: ProcessIdentity & { ppid: number }): void {
    const record = this.require(input);
    record.ppid = input.ppid;
    record.reparented = true;
    this.events.push({
      type: 'reparent',
      workerId: record.workerId,
      pid: record.pid,
      startId: record.startId,
      ppid: input.ppid,
    });
  }

  recordMcp(input: McpTranscriptEvent): void {
    const record = this.require(input);
    if (record.workerId !== input.workerId) {
      throw new Error('MCP transcript worker does not match process owner');
    }
    this.mcp.push({ ...input });
    this.events.push({
      type: 'mcp',
      workerId: input.workerId,
      pid: input.pid,
      startId: input.startId,
      method: input.method,
    });
  }

  ownerOf(identity: ProcessIdentity): string | null {
    return this.records.get(identityKey(identity))?.workerId ?? null;
  }

  ownerOfPidOnly(pid: number): string | null {
    void pid;
    return null;
  }

  recordOf(identity: ProcessIdentity): OwnedProcess | null {
    return this.records.get(identityKey(identity)) ?? null;
  }

  ownedBy(workerId: string): OwnedProcess[] {
    return [...this.records.values()].filter((row) => row.workerId === workerId);
  }

  lifecycle(): LifecycleEvent[] {
    return this.events.map((event) => ({ ...event }));
  }

  transcripts(): McpTranscriptEvent[] {
    return this.mcp.map((event) => ({ ...event }));
  }

  private require(identity: ProcessIdentity): OwnedProcess {
    const record = this.records.get(identityKey(identity));
    if (record === undefined) {
      throw new Error(`unknown process identity ${identityKey(identity)}`);
    }
    return record;
  }
}
