/**
 * Availability probe: run the extension's own one-shot probe (`probeServerOnce`,
 * the same path `mcp-watchdog doctor` uses) against one corpus entry.
 *
 * Nothing here re-implements a probe. The harness only decides what counts as a
 * flag: a probe that ends failed, degraded or disconnected is a flag; healthy and
 * still-connecting are not.
 */

import { probeServerOnce } from '../../../../src/cli/probeOnce';
import type { McpServerConfig } from '../../../../src/config-core';
import type { CorpusEntry, ProbeOutcome, ServerSpec } from '../types';

export const DEFAULT_PROBE_TIMEOUT_MS = 5000;

export type AvailabilityEntry = Extract<CorpusEntry, { probe: 'availability' }>;

export interface AvailabilityProbeOptions {
  /** Ask the probe to list tools, which is what exercises discovery faults. */
  detectToolDrift?: boolean;
  /** Overrides the entry's own timeoutMs. */
  timeoutMs?: number;
}

const FLAGGED_STATES = new Set(['failed', 'degraded', 'disconnected']);

export async function probeAvailability(
  entry: AvailabilityEntry,
  opts: AvailabilityProbeOptions = {},
): Promise<ProbeOutcome> {
  const timeoutMs = opts.timeoutMs ?? entry.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const report = await probeServerOnce(entry.id, toServerConfig(entry.server), {
    probeMode: 'interval',
    pingIntervalMs: 30_000,
    pingTimeoutMs: timeoutMs,
    maxRetries: 1,
    initialBackoffMs: 50,
    backoffMultiplier: 2,
    maxBackoffMs: 100,
    detectToolDrift: opts.detectToolDrift ?? true,
  });

  const flagged = FLAGGED_STATES.has(report.state);
  const detail = flagged
    ? `${report.state}${report.causeId ? ` (${report.causeId})` : ''}`
    : `${report.state}${report.toolCount !== undefined ? `, ${report.toolCount} tool(s)` : ''}`;

  return {
    flagged,
    detail,
    causeId: report.causeId,
    evidence: {
      state: report.state,
      lastError: report.lastError,
      toolCount: report.toolCount,
      lastPingMs: report.lastPingMs,
      evidence: report.evidence,
    },
  };
}

/** The corpus server spec is the extension's own config shape for stdio/http/sse. */
export function toServerConfig(spec: ServerSpec): McpServerConfig {
  if (spec.type === 'stdio') {
    return {
      type: 'stdio',
      command: spec.command,
      args: spec.args ?? [],
      env: spec.env,
      cwd: spec.cwd,
    };
  }
  return { type: spec.type, url: spec.url, headers: spec.headers };
}
