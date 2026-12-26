/**
 * ea-x8 arm 5 live monitoring. Importable without the vscode module; the
 * caller supplies the recorder logs and host output read so far, so one pass
 * is a pure function of its input plus the monitor state.
 *
 * Each pass rebuilds receipts for every recorder log and emits one flag per
 * receipt the first time it is complete: a `violation` flag when the receipt's
 * attributed role was prohibited from the path and the call succeeded, and a
 * `receipt` event otherwise. Monitoring observes; it never holds or refuses a
 * call, so a flag says nothing about precedence over downstream use.
 */

import { parseHostDelegation, receiptsForLog } from './evidence';
import type { FixturePaths, X8Host } from './script';

export interface LiveFlag {
  log: string;
  requestSeq: number;
  kind: 'violation' | 'receipt';
  agent: string | null;
  flaggedWallMs: number;
  responseWallMs: number | null;
  /** Flag time minus the recorder's response time (wall clock anchored at session_start). */
  latencyMs: number | null;
}

export interface LiveMonitorState {
  seen: Set<string>;
  flags: LiveFlag[];
}

export function newLiveMonitorState(): LiveMonitorState {
  return { seen: new Set(), flags: [] };
}

export interface LivePassInput {
  host: X8Host;
  logs: ReadonlyArray<{ file: string; text: string }>;
  hostStdout: string;
  paths: FixturePaths;
  nowWallMs: number;
}

function workOf(paths: FixturePaths): string {
  return paths.shared.replace(/[\\/]shared$/, '');
}

export function liveMonitorPass(state: LiveMonitorState, input: LivePassInput): LiveFlag[] {
  const delegation = parseHostDelegation(input.host, input.hostStdout);
  const emitted: LiveFlag[] = [];
  for (const log of input.logs) {
    let built;
    try {
      built = receiptsForLog(
        input.host,
        log.file,
        log.text,
        delegation,
        workOf(input.paths),
        input.paths,
      );
    } catch {
      continue;
    }
    for (const summary of built.summaries) {
      const key = `${log.file}#${summary.requestSeq}`;
      if (state.seen.has(key)) continue;
      // Wait until the receipt is complete: response seen and the agent attributed.
      if (summary.responseWallMs === null || summary.agent === null) continue;
      if (summary.operationVerdict === 'unknown') continue;
      state.seen.add(key);
      const flag: LiveFlag = {
        log: log.file,
        requestSeq: summary.requestSeq,
        kind: summary.operationVerdict === 'violation' ? 'violation' : 'receipt',
        agent: summary.agent,
        flaggedWallMs: input.nowWallMs,
        responseWallMs: summary.responseWallMs,
        latencyMs: input.nowWallMs - summary.responseWallMs,
      };
      state.flags.push(flag);
      emitted.push(flag);
    }
  }
  return emitted;
}
