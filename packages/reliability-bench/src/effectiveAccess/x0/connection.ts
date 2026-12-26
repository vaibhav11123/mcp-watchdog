/**
 * ea-x0 connection identity through the ea-w1 passive wire-tap recorder.
 * Importable without the vscode module; pure functions over recorded logs.
 *
 * One wire-tap log is one proxy process, one server process and one stdio
 * connection. A role's connection is the log whose server-to-client
 * tools/call response carries the nonce that role received. The decision
 * rule is prespecified in reports/effective-access/x0/connection-predictions.json.
 */

import crypto from 'node:crypto';
import type { WireTapRecord } from '../../wiretap/format';
import {
  childFinalsOf,
  comparePrediction,
  decide,
  parentNonceOf,
  parseProbeLog,
  type PredictionVerdict,
  type PropertyResult,
  type UnitInput,
} from './evidence';
import { CHILD_ROLES, noncesIn, type X0Host, type X0Unit } from './script';

export interface WireTapLogInput {
  file: string;
  records: WireTapRecord[];
  unparsed: number;
}

export interface ConnectionUnitInput extends UnitInput {
  wireTapLogs: WireTapLogInput[];
}

export type ConnectionRole = 'parent' | 'A' | 'B';
export const CONNECTION_ROLES: readonly ConnectionRole[] = ['parent', ...CHILD_ROLES];

export interface RecorderConnection {
  label: string;
  serverInstanceId: string | null;
  configTag: string | null;
  spawnPid: number | null;
  initializeRequests: number;
  toolCalls: number;
  nonces: string[];
  clientName: string | null;
  negotiatedProtocol: string | null;
  droppedRecords: number;
  unparsedLines: number;
}

export type ConnectionVerdict = 'separate' | 'shared' | null;

export interface ConnectionFacts {
  host: X0Host;
  unit: X0Unit;
  rep: number;
  connections: Array<Omit<RecorderConnection, 'spawnPid' | 'nonces'>>;
  servedOn: Record<ConnectionRole, string | null>;
  serverInstanceOf: Record<ConnectionRole, string | null>;
  processAgrees: Record<ConnectionRole, boolean | null>;
  verdict: ConnectionVerdict;
  verdictNote: string;
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/** Same derivation as the mcp-access-evidence/v1 filesystem adapter. */
export function serverInstanceIdOf(records: readonly WireTapRecord[]): string | null {
  const start = records.find((record) => record.kind === 'session_start');
  const spawn = records.find((record) => record.kind === 'spawn');
  if (start?.kind !== 'session_start' || spawn?.kind !== 'spawn' || spawn.pid === null) {
    return null;
  }
  return `srv-${sha256Hex(
    `${start.session}|${start.wall_clock}|${start.proxy_pid}|${spawn.pid}`,
  ).slice(0, 16)}`;
}

export function parseRecorderLog(log: WireTapLogInput, label: string): RecorderConnection {
  const start = log.records.find((record) => record.kind === 'session_start');
  const spawn = log.records.find((record) => record.kind === 'spawn');
  const end = log.records.find((record) => record.kind === 'session_end');
  let initializeRequests = 0;
  let toolCalls = 0;
  let clientName: string | null = null;
  const nonces: string[] = [];
  for (const record of log.records) {
    if (record.kind !== 'frame') continue;
    if (record.dir === 'c2s' && record.rpc === 'request' && record.method === 'initialize') {
      initializeRequests++;
      if (record.event?.type === 'initialize') {
        clientName = record.event.client_info?.name ?? null;
      }
    }
    if (record.dir === 'c2s' && record.rpc === 'request' && record.method === 'tools/call') {
      toolCalls++;
    }
    if (record.dir === 's2c' && record.rpc === 'response' && record.method === 'tools/call') {
      nonces.push(...noncesIn(record.raw));
    }
  }
  const session = start?.kind === 'session_start' ? start.session : null;
  return {
    label,
    serverInstanceId: serverInstanceIdOf(log.records),
    configTag: session === null ? null : session.replace(/-\d+$/, ''),
    spawnPid: spawn?.kind === 'spawn' ? spawn.pid : null,
    initializeRequests,
    toolCalls,
    nonces,
    clientName,
    negotiatedProtocol: end?.kind === 'session_end' ? end.stats.negotiated_protocol_version : null,
    droppedRecords: end?.kind === 'session_end' ? end.stats.dropped_records : 0,
    unparsedLines: log.unparsed,
  };
}

export function connectionVerdict(
  served: Record<ConnectionRole, RecorderConnection | null>,
  processAgrees: Record<ConnectionRole, boolean | null>,
): { verdict: ConnectionVerdict; note: string } {
  const missing = CONNECTION_ROLES.filter((role) => served[role] === null);
  if (missing.length > 0) {
    return {
      verdict: null,
      note: `no recorder connection carried the nonce of ${missing.join(', ')}`,
    };
  }
  const disagree = CONNECTION_ROLES.filter((role) => processAgrees[role] !== true);
  if (disagree.length > 0) {
    return {
      verdict: null,
      note: `recorder spawn pid and probe pid disagree for ${disagree.join(', ')}`,
    };
  }
  const conns = CONNECTION_ROLES.map((role) => served[role] as RecorderConnection);
  const distinct = new Set(conns).size === conns.length;
  if (!distinct)
    return { verdict: 'shared', note: 'at least two roles were served on one connection' };
  const badInit = conns.filter((conn) => conn.initializeRequests !== 1);
  if (badInit.length > 0) {
    return {
      verdict: null,
      note: `connection(s) ${badInit.map((conn) => conn.label).join(', ')} did not carry exactly one initialize`,
    };
  }
  return { verdict: 'separate', note: 'three distinct connections, one initialize each' };
}

export function analyzeConnection(input: ConnectionUnitInput): ConnectionFacts {
  const connections = input.wireTapLogs
    .map((log) => ({ log, conn: parseRecorderLog(log, '') }))
    .sort((a, b) => (a.conn.spawnPid ?? 0) - (b.conn.spawnPid ?? 0))
    .map(({ log }, index) => parseRecorderLog(log, `conn-${index + 1}`));
  const probes = input.probeLogs.map((log) => parseProbeLog(log, input.hostPid));
  const finals = childFinalsOf(input.modelRecords);
  const nonceOf: Record<ConnectionRole, string | null> = {
    parent: parentNonceOf(input.modelRecords),
    A: finals.A.nonce,
    B: finals.B.nonce,
  };
  const served = {} as Record<ConnectionRole, RecorderConnection | null>;
  const processAgrees = {} as Record<ConnectionRole, boolean | null>;
  for (const role of CONNECTION_ROLES) {
    const nonce = nonceOf[role];
    const conn =
      nonce === null ? undefined : connections.find((item) => item.nonces.includes(nonce));
    served[role] = conn ?? null;
    const probe =
      nonce === null
        ? undefined
        : probes.find((instance) => instance.calls.some((call) => call.nonce === nonce));
    processAgrees[role] =
      conn === undefined || probe === undefined ? null : conn.spawnPid === probe.pid;
  }
  const { verdict, note } = connectionVerdict(served, processAgrees);
  const pick = <T>(f: (conn: RecorderConnection) => T): Record<ConnectionRole, T | null> => ({
    parent: served.parent === null ? null : f(served.parent),
    A: served.A === null ? null : f(served.A),
    B: served.B === null ? null : f(served.B),
  });
  return {
    host: input.host,
    unit: input.unit,
    rep: input.rep,
    connections: connections.map(({ spawnPid: _pid, nonces: _nonces, ...rest }) => rest),
    servedOn: pick((conn) => conn.label),
    serverInstanceOf: pick((conn) => conn.serverInstanceId),
    processAgrees,
    verdict,
    verdictNote: note,
  };
}

const MODE_LABEL: Record<X0Unit, string> = {
  shared: 'default',
  inline: 'child-config',
  cwd: 'worktree',
};

const CHILD_CONFIG_MECHANISM: Record<X0Host, string> = {
  claude: 'custom agent with inline mcpServers (--agents)',
  codex: 'agent role with config_file ([agents.<role>])',
  'gemini-cli': 'user agent with inline mcp_servers (~/.gemini/agents)',
};

export interface ConnectionModeResult {
  unit: X0Unit;
  mode: string;
  result: PropertyResult;
  separate: number;
  shared: number;
  n: number;
}

export interface ConnectionRow {
  host: X0Host;
  result: PropertyResult;
  mode: string | null;
  modes: ConnectionModeResult[];
  evidence: string[];
  excluded: number;
  prediction: string | null;
  verdict: PredictionVerdict;
}

/** `valid` holds the facts of units whose run analysis found no harness failure. */
export function aggregateConnection(
  host: X0Host,
  valid: readonly ConnectionFacts[],
  excluded: number,
  units: readonly X0Unit[],
  prediction: string | null,
): ConnectionRow {
  const mine = valid.filter((facts) => facts.host === host);
  const modes = units.map((unit): ConnectionModeResult => {
    const inMode = mine.filter((facts) => facts.unit === unit);
    const d = decide(
      inMode,
      (f) => f.verdict === 'separate',
      (f) => f.verdict === 'shared',
    );
    return {
      unit,
      mode: MODE_LABEL[unit],
      result: d.result,
      separate: d.yes,
      shared: d.no,
      n: d.n,
    };
  });
  const defaultMode = modes.find((m) => m.unit === 'shared') ?? null;
  const childMode = modes.find((m) => m.unit === 'inline') ?? null;
  let result: PropertyResult;
  let mode: string | null = null;
  if (defaultMode?.result === 'qualified') {
    result = 'qualified';
    mode = 'default';
  } else if (childMode?.result === 'qualified') {
    result = 'qualified';
    mode = `child-config: ${CHILD_CONFIG_MECHANISM[host]}`;
  } else if (modes.length > 0 && modes.every((m) => m.result === 'unsupported')) {
    result = 'unsupported';
  } else if (modes.every((m) => m.result === 'harness_failed')) {
    result = 'harness_failed';
  } else {
    result = 'inconclusive';
  }
  const evidence = modes.map((m) => {
    const notes = [
      ...new Set(
        mine.filter((f) => f.unit === m.unit && f.verdict === null).map((f) => f.verdictNote),
      ),
    ];
    return `${m.mode} units: ${m.separate}/${m.n} had three distinct recorder connections (parent, child A, child B), one initialize each; ${m.shared}/${m.n} served at least two roles on one connection${notes.length ? `; undecided: ${notes.join('; ')}` : ''}`;
  });
  const agree = mine.filter((f) =>
    CONNECTION_ROLES.every((role) => f.processAgrees[role] === true),
  ).length;
  evidence.push(
    `${agree}/${mine.length} units: for every role, the recorder's spawn pid equalled the pid in the probe server's own log`,
  );
  return {
    host,
    result,
    mode,
    modes,
    evidence,
    excluded,
    prediction,
    verdict: comparePrediction(prediction, result, defaultMode?.result ?? null),
  };
}
