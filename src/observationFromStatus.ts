import {
  emptyObservation,
  type CauseId,
  type RuntimeObservation,
} from '../packages/probe-core/src/diagnostics/index';
import type { ServerStatus } from './monitor';
import { diagnoseFailure } from './failureTriage';

function authFromCause(causeId: CauseId): RuntimeObservation['auth'] {
  switch (causeId) {
    case 'auth.missing':
      return 'missing';
    case 'auth.rejected':
      return 'rejected';
    case 'auth.expired':
      return 'expired';
    case 'auth.oauth_needed':
      return 'missing';
    default:
      return 'unknown';
  }
}

/**
 * Map monitor status → RuntimeObservation for verifyRecovery.
 * Host is always Unknown (dual-truth). Never invent discovery/execution success
 * without probe evidence (or successful listTools via toolCount).
 */
export function observationFromStatus(status: ServerStatus): RuntimeObservation {
  const hostConnection = 'unknown' as const;
  const ev = status.evidence;

  if (status.state === 'connecting') {
    return emptyObservation({ hostConnection });
  }

  if (status.state === 'disconnected') {
    return emptyObservation({
      process: 'exited',
      transport: 'disconnected',
      hostConnection,
    });
  }

  if (status.state === 'healthy') {
    // Monitor only sets healthy after ping evidence — trust transport/process.
    const listOk = ev?.listTools?.state === 'observed_success' || status.toolCount !== undefined;
    const listFailed = ev?.listTools?.state === 'observed_failure';
    const authProbeOk = ev?.authProbe?.state === 'observed_success';
    const authFail = ev?.authProbe?.state === 'observed_failure';
    // Auth: explicit probe wins; otherwise ping-healthy after an auth failure is the
    // practical authorized-session signal when authProbe is not configured (not host session).
    const auth: RuntimeObservation['auth'] = authFail
      ? 'rejected'
      : authProbeOk || !ev?.authProbe || ev.authProbe.state === 'not_tested'
        ? 'ok'
        : 'unknown';

    return emptyObservation({
      process: 'running',
      transport: 'connected',
      // Never invent discovery success without listTools evidence / toolCount.
      discovery: listOk ? 'success' : listFailed ? 'failed' : 'unknown',
      auth,
      hostConnection,
      execution: authProbeOk ? 'successful' : authFail ? 'failed' : 'not_tested',
    });
  }

  const causeId = diagnoseFailure({
    serverName: status.name,
    lastError: status.lastError,
    lastProbeError: status.lastProbeError,
    failureContext: status.failureContext,
  }).causeId;

  if (status.state === 'degraded') {
    const pingOk = ev?.ping?.state === 'observed_success' || status.lastPingMs !== undefined;
    const pingFail = ev?.ping?.state === 'observed_failure';
    const listOk = ev?.listTools?.state === 'observed_success';
    const listFail = ev?.listTools?.state === 'observed_failure';
    const authCause = causeId.startsWith('auth.');
    const transportFail =
      causeId === 'transport.http' ||
      causeId === 'transport.timeout' ||
      causeId.startsWith('spawn.') ||
      pingFail;
    return emptyObservation({
      discovery: listOk ? 'success' : listFail ? 'failed' : 'unknown',
      transport: pingOk ? 'connected' : transportFail ? 'disconnected' : 'unknown',
      auth: authCause ? authFromCause(causeId) : 'unknown',
      // Only mark execution failed when auth/list evidence says so — not every lastError.
      execution: authCause || listFail ? 'failed' : 'not_tested',
      process: causeId.startsWith('spawn.') ? 'exited' : 'unknown',
      hostConnection,
      retryExhausted: /max retries exceeded/i.test(status.lastError ?? ''),
    });
  }

  // failed — do not invent discovery failure for transport/spawn; leave unknown when untested
  if (causeId.startsWith('auth.')) {
    return emptyObservation({
      discovery: 'unknown',
      transport: 'unknown',
      auth: authFromCause(causeId),
      hostConnection,
      execution: 'not_tested',
    });
  }
  if (causeId === 'transport.http' || causeId === 'transport.timeout') {
    return emptyObservation({
      discovery: 'unknown',
      transport: 'disconnected',
      hostConnection,
      execution: 'not_tested',
    });
  }
  if (causeId.startsWith('spawn.')) {
    return emptyObservation({
      process: 'exited',
      transport: 'disconnected',
      discovery: 'unknown',
      hostConnection,
      execution: 'not_tested',
    });
  }
  return emptyObservation({
    discovery: 'unknown',
    transport: 'disconnected',
    hostConnection,
    execution: 'not_tested',
  });
}
