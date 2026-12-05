import { describe, expect, it } from 'vitest';
import { evidenceSuccess } from '../../packages/probe-core/src/diagnostics/index';
import { observationFromStatus } from '../../src/observationFromStatus';
import { verifyAfterFix } from '../../src/verifyRecovery';

describe('observationFromStatus + verify', () => {
  it('healthy without list evidence does not invent discovery success', () => {
    const o = observationFromStatus({
      name: 'echo',
      state: 'healthy',
      retryCount: 0,
      lastPingMs: 12,
      evidence: {
        generation: 1,
        ping: evidenceSuccess('ping', 1, 'ok'),
        listTools: { state: 'not_tested', source: 'listTools', generation: 1, observedAtMs: 0 },
      },
    });
    expect(o.transport).toBe('connected');
    expect(o.discovery).toBe('unknown');
    expect(o.auth).toBe('unknown');
    expect(o.execution).toBe('not_tested');
    expect(o.hostConnection).toBe('unknown');
  });

  it('healthy with toolCount maps discovery success but not invent auth ok', () => {
    const o = observationFromStatus({
      name: 'echo',
      state: 'healthy',
      retryCount: 0,
      lastPingMs: 12,
      toolCount: 3,
    });
    expect(o.discovery).toBe('success');
    expect(o.auth).toBe('unknown');
    expect(o.execution).toBe('not_tested');
    expect(o.hostConnection).toBe('unknown');
  });

  it('auth failure maps and verify resolves after evidenced healthy', () => {
    const before = observationFromStatus({
      name: 'svc',
      state: 'failed',
      retryCount: 1,
      lastError: 'No token provided',
    });
    expect(before.auth).toBe('missing');
    const after = observationFromStatus({
      name: 'svc',
      state: 'healthy',
      retryCount: 0,
      lastPingMs: 10,
      toolCount: 1,
      evidence: {
        generation: 2,
        ping: evidenceSuccess('ping', 2, 'ok'),
        listTools: evidenceSuccess('listTools', 2, { toolCount: 1 }),
        authProbe: evidenceSuccess('authProbe', 2, 'ok'),
      },
    });
    expect(after.auth).toBe('ok');
    expect(after.discovery).toBe('success');
    expect(verifyAfterFix({ before, after })).toBe('resolved');
  });

  it('degraded after Fix does not verify as resolved', () => {
    const before = observationFromStatus({
      name: 'svc',
      state: 'failed',
      retryCount: 1,
      lastError: 'Connection closed',
    });
    const after = observationFromStatus({
      name: 'svc',
      state: 'degraded',
      retryCount: 0,
      lastError: 'tool failed',
      lastPingMs: 5,
      evidence: {
        generation: 3,
        ping: evidenceSuccess('ping', 3, 'ok'),
        listTools: {
          state: 'observed_failure',
          source: 'listTools',
          generation: 3,
          observedAtMs: 0,
          note: 'tool failed',
        },
      },
    });
    expect(after.discovery).toBe('failed');
    expect(after.execution).toBe('not_tested');
    // Discovery newly failed vs prior spawn-style failure can score worsened or unresolved.
    expect(['unresolved', 'worsened']).toContain(verifyAfterFix({ before, after }));
  });

  it('degraded probe-fail does not invent discovery success', () => {
    const o = observationFromStatus({
      name: 'svc',
      state: 'degraded',
      retryCount: 1,
      lastError: 'MCP error -32001: Request timed out',
    });
    expect(o.discovery).not.toBe('success');
    expect(o.transport).not.toBe('connected');
  });
});
