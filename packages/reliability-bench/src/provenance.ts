/**
 * Reproducible RunProvenance + A2/A3 observation-sufficiency rules.
 *
 * Every live or wire-protocol run records exact Watchdog SHA, client binary
 * version and flags, OS/arch, MCP SDK version, transport, negotiated protocol
 * revision, notification mechanism, schedule/seed, raw event status, and the
 * actual observation surface. Insufficient observation ALWAYS grades INCONCLUSIVE.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type NotificationMechanism =
  | 'legacy_tools_list_changed'
  | 'subscriptions_listen_2026_07_28'
  | 'none'
  | 'unknown';

export type ObservationSurface =
  | 'model_facing_http'
  | 'thread_scoped_status'
  | 'sdk_client_catalog'
  | 'host_lm_tools'
  | 'wire_protocol_trace';

export interface RunProvenance {
  watchdogSha: string | null;
  watchdogDirty: boolean | null;
  clientName: string;
  clientVersion: string;
  clientFlags: string[];
  os: string;
  arch: string;
  nodeVersion: string;
  mcpSdkVersion: string | null;
  transport: 'stdio' | 'streamable-http' | 'in-memory';
  negotiatedProtocolRevision: string | null;
  notificationMechanism: NotificationMechanism;
  scheduleId: string;
  seed: number;
  observationSurface: ObservationSurface;
  observedModelFacing: boolean;
  rawLogCaptured: boolean;
  verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE' | 'HARNESS_ERROR';
  inconclusiveReason?: string;
}

export function readGitProvenance(repoRoot = process.cwd()): {
  sha: string | null;
  dirty: boolean | null;
} {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
    }).trim();
    return { sha: sha || null, dirty: status.length > 0 };
  } catch {
    return { sha: null, dirty: null };
  }
}

export function readMcpSdkVersion(repoRoot = process.cwd()): string | null {
  try {
    const pkgPath = path.join(
      repoRoot,
      'node_modules',
      '@modelcontextprotocol',
      'sdk',
      'package.json',
    );
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return parsed.version ?? null;
  } catch {
    return null;
  }
}

export interface InitializeWireRecord {
  requestedProtocolVersion: string | null;
  negotiatedProtocolVersion: string | null;
  clientInfo?: { name?: string; version?: string };
}

export function extractInitializeRecordFromEvents(
  events: ReadonlyArray<Record<string, unknown>>,
): InitializeWireRecord {
  const init = events.find((e) => e.type === 'mcp.initialize');
  if (!init) {
    return { requestedProtocolVersion: null, negotiatedProtocolVersion: null };
  }
  return {
    requestedProtocolVersion:
      typeof init.requestedProtocolVersion === 'string' ? init.requestedProtocolVersion : null,
    negotiatedProtocolVersion:
      typeof init.negotiatedProtocolVersion === 'string' ? init.negotiatedProtocolVersion : null,
    clientInfo:
      init.clientInfo && typeof init.clientInfo === 'object'
        ? (init.clientInfo as { name?: string; version?: string })
        : undefined,
  };
}

export function extractInitializeRecordFromJsonl(eventsFilePath: string): InitializeWireRecord {
  try {
    const lines = fs
      .readFileSync(eventsFilePath, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    return extractInitializeRecordFromEvents(lines);
  } catch {
    return { requestedProtocolVersion: null, negotiatedProtocolVersion: null };
  }
}

export function inferNotificationMechanism(args: {
  protocolRevision: string | null;
  subscriptionRequested?: boolean;
  subscriptionAcknowledged?: boolean;
  notifySent?: boolean;
}): NotificationMechanism {
  if (args.protocolRevision === '2026-07-28') {
    if (args.subscriptionRequested && args.subscriptionAcknowledged) {
      return 'subscriptions_listen_2026_07_28';
    }
    return 'none';
  }
  if (args.notifySent) return 'legacy_tools_list_changed';
  return args.protocolRevision ? 'legacy_tools_list_changed' : 'unknown';
}

export function evaluateObservationSufficiency(args: {
  reachAckComplete: boolean;
  notificationSent: boolean;
  notificationMechanism: NotificationMechanism;
  protocolRevision: string | null;
  subscriptionAckRequired?: boolean;
  subscriptionAcknowledged?: boolean;
  observedTargetSurface: boolean;
}): { sufficient: boolean; reason?: string } {
  if (!args.reachAckComplete) {
    return { sufficient: false, reason: 'missing_barrier_or_ordering_acks' };
  }
  if (!args.observedTargetSurface) {
    return { sufficient: false, reason: 'target_observation_surface_missing' };
  }
  if (args.protocolRevision === '2026-07-28' || args.subscriptionAckRequired) {
    if (!args.subscriptionAcknowledged) {
      return {
        sufficient: false,
        reason: 'client_did_not_subscribe_or_missing_subscriptions_acknowledged',
      };
    }
  }
  if (!args.notificationSent) {
    return { sufficient: false, reason: 'notification_delivery_not_proven' };
  }
  return { sufficient: true };
}

export function collectRunProvenance(args: {
  repoRoot?: string;
  clientName: string;
  clientVersion: string;
  clientFlags: string[];
  transport: RunProvenance['transport'];
  negotiatedProtocolRevision: string | null;
  notificationMechanism: NotificationMechanism;
  scheduleId: string;
  seed: number;
  observationSurface: ObservationSurface;
  observedModelFacing: boolean;
  rawLogCaptured: boolean;
  verdict: RunProvenance['verdict'];
  inconclusiveReason?: string;
}): RunProvenance {
  const git = readGitProvenance(args.repoRoot);
  return {
    watchdogSha: git.sha,
    watchdogDirty: git.dirty,
    clientName: args.clientName,
    clientVersion: args.clientVersion,
    clientFlags: [...args.clientFlags],
    os: os.platform(),
    arch: os.arch(),
    nodeVersion: process.version,
    mcpSdkVersion: readMcpSdkVersion(args.repoRoot),
    transport: args.transport,
    negotiatedProtocolRevision: args.negotiatedProtocolRevision,
    notificationMechanism: args.notificationMechanism,
    scheduleId: args.scheduleId,
    seed: args.seed,
    observationSurface: args.observationSurface,
    observedModelFacing: args.observedModelFacing,
    rawLogCaptured: args.rawLogCaptured,
    verdict: args.verdict,
    ...(args.inconclusiveReason ? { inconclusiveReason: args.inconclusiveReason } : {}),
  };
}
