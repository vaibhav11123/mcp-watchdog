import { describe, expect, it } from 'vitest';
import { decideAlert } from '../../src/alerts';
import type { ServerStatus } from '../../src/monitor';

const base = (state: ServerStatus['state'], extra?: Partial<ServerStatus>): ServerStatus => ({
  name: 'mem',
  state,
  retryCount: 0,
  ...extra,
});

const emptyFlap = { failureTimes: [] as number[], flapping: false, flapAlertSent: false };

describe('decideAlert', () => {
  it('failed transition emits error with ≤3 toast actions (S-TOAST-01)', () => {
    const r = decideAlert(
      base('healthy'),
      base('failed', { lastError: 'No token provided' }),
      undefined,
      'failures',
      1000,
      emptyFlap,
    );
    expect(r.alert?.kind).toBe('error');
    expect(r.alert?.actions).toEqual(['Fix…', 'Show Log', 'Mute 1h']);
    expect(r.alert?.actions.length).toBeLessThanOrEqual(3);
    expect(r.alert?.message).toMatch(/Missing credential/);
  });

  it('degraded→failed (maxRetries exhausted) emits error alert', () => {
    const r = decideAlert(
      base('degraded', { lastError: 'Not connected' }),
      base('failed', { lastError: 'Max retries exceeded' }),
      undefined,
      'failures',
      1000,
      emptyFlap,
      500,
    );
    expect(r.alert?.kind).toBe('error');
    expect(r.alert?.message).toMatch(/^MCP mem:/);
    expect(r.degradedSince).toBeUndefined();
  });

  it('degraded with recovery in <60s emits no alert immediately', () => {
    const r = decideAlert(
      base('healthy'),
      base('degraded'),
      undefined,
      'failures',
      1000,
      emptyFlap,
    );
    expect(r.alert).toBeUndefined();
    expect(r.degradedSince).toBe(1000);
  });

  it('degraded sustained 60s emits warning', () => {
    const r = decideAlert(
      base('degraded'),
      base('degraded', { lastError: 'timeout' }),
      undefined,
      'failures',
      61_000,
      emptyFlap,
      0,
      60_000,
    );
    expect(r.alert?.kind).toBe('warning');
  });

  it('recovery alert only when notify=all', () => {
    const none = decideAlert(
      base('failed'),
      base('healthy'),
      undefined,
      'failures',
      1000,
      emptyFlap,
    );
    expect(none.alert).toBeUndefined();
    const all = decideAlert(base('failed'), base('healthy'), undefined, 'all', 1000, emptyFlap);
    expect(all.alert?.kind).toBe('info');
  });

  it('mute window suppresses alerts', () => {
    const r = decideAlert(
      base('healthy'),
      base('failed'),
      { muteUntil: 5000 },
      'failures',
      1000,
      emptyFlap,
    );
    expect(r.alert).toBeUndefined();
  });

  it('notify=none never alerts', () => {
    const r = decideAlert(base('healthy'), base('failed'), undefined, 'none', 1000, emptyFlap);
    expect(r.alert).toBeUndefined();
  });

  it('4 failures in 10m emits single flap alert', () => {
    let flap = { ...emptyFlap };
    for (let i = 0; i < 4; i++) {
      const r = decideAlert(
        base('healthy'),
        base('degraded'),
        undefined,
        'failures',
        i * 60_000,
        flap,
      );
      flap = r.flap;
      if (i === 3) {
        expect(r.alert?.kind).toBe('flap');
      } else if (i < 3) {
        expect(r.alert).toBeUndefined();
      }
    }
  });
});

describe('retrying a server that never answered', () => {
  it('is not a flap: the failed alert names the cause instead', () => {
    let flap = { ...emptyFlap };
    for (let i = 0; i < 6; i++) {
      const r = decideAlert(
        base('connecting'),
        base('degraded'),
        undefined,
        'failures',
        i * 1_000,
        flap,
      );
      flap = r.flap;
      expect(r.alert).toBeUndefined();
    }
    expect(flap.flapping).toBe(false);
    const failed = decideAlert(
      base('degraded'),
      base('failed'),
      undefined,
      'failures',
      7_000,
      flap,
    );
    expect(failed.alert?.kind).toBe('error');
  });

  it('counts retry failures once the server has answered before', () => {
    let flap = decideAlert(
      base('connecting'),
      base('healthy'),
      undefined,
      'failures',
      0,
      emptyFlap,
    ).flap;
    let last;
    for (let i = 1; i <= 4; i++) {
      last = decideAlert(
        base('connecting'),
        base('degraded'),
        undefined,
        'failures',
        i * 1_000,
        flap,
      );
      flap = last.flap;
    }
    expect(last?.alert?.kind).toBe('flap');
  });
});
