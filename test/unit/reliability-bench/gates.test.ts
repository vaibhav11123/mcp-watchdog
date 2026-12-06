import { describe, expect, it } from 'vitest';
import {
  catalogRaceVerdict,
  scoreCatalogRaceGates,
  unknownGates,
} from '../../../packages/reliability-bench/src/gates';
import { applyCatalogPublication } from '../../../packages/reliability-bench/src/policies/reconcile';
import {
  codexHostFacingCapability,
  probeLiveCodexEnvironment,
} from '../../../packages/reliability-bench/src/adapters/codex';
import { runCatalogRaceB } from '../../../packages/reliability-bench/src/scenarios/catalogRace';

describe('gates defaults', () => {
  it('unknownGates fills required keys', () => {
    const g = unknownGates();
    expect(g.reach).toBe('unknown');
    expect(g.trigger).toBe('unknown');
    expect(g.detect).toBe('unknown');
    expect(g.roadblock).toBe('unknown');
  });
});

describe('host-facing capability and verdict', () => {
  it('live Codex reports status (thread-bound mcpServerStatus/list)', () => {
    expect(codexHostFacingCapability('live')).toBe('status');
  });

  it('missing host-facing yields INCONCLUSIVE not FAIL', () => {
    expect(
      catalogRaceVerdict({
        hostFacingAvailable: false,
        staleOverwriteDetected: true,
        expectFail: true,
      }),
    ).toBe('INCONCLUSIVE');
  });

  it('experimental control can FAIL when overwrite detected', () => {
    expect(
      catalogRaceVerdict({
        hostFacingAvailable: true,
        staleOverwriteDetected: true,
        expectFail: true,
      }),
    ).toBe('FAIL');
  });
});

describe('scoreCatalogRaceGates', () => {
  it('marks unsupported host signal when host-facing missing', () => {
    const g = scoreCatalogRaceGates({
      staleOverwriteDetected: true,
      notificationReachedClient: true,
      hostRequestedUpdatedCatalog: true,
      hostFacingAvailable: false,
    });
    expect(g.roadblock).toBe('unsupported_host_signal');
    expect(g.detect).toBe('unknown');
  });

  it('detects stale overwrite when host-facing available', () => {
    const g = scoreCatalogRaceGates({
      staleOverwriteDetected: true,
      notificationReachedClient: true,
      hostRequestedUpdatedCatalog: true,
      hostFacingAvailable: true,
    });
    expect(g.trigger).toBe('triggered');
    expect(g.detect).toBe('detected');
    expect(g.failure_fingerprint).toBe('stale_discovery_overwrite');
  });
});

describe('publication guard ablation (M018)', () => {
  it('none accepts stale generation', () => {
    const r = applyCatalogPublication({
      current: ['alpha', 'beta', 'gamma'],
      currentGeneration: 2,
      incoming: ['alpha', 'beta'],
      incomingGeneration: 1,
      guard: 'none',
    });
    expect(r.tools).toEqual(['alpha', 'beta']);
    expect(r.rejectedStale).toBe(false);
  });

  it('epoch_plus_generation rejects older generation', () => {
    const r = applyCatalogPublication({
      current: ['alpha', 'beta', 'gamma'],
      currentGeneration: 2,
      incoming: ['alpha', 'beta'],
      incomingGeneration: 1,
      guard: 'epoch_plus_generation',
    });
    expect(r.tools).toEqual(['alpha', 'beta', 'gamma']);
    expect(r.rejectedStale).toBe(true);
  });
});

describe('live Codex probe never invents a finding', () => {
  it('returns INCONCLUSIVE when binary missing', async () => {
    const prevBin = process.env.CODEX_BIN;
    const prevPath = process.env.PATH;
    delete process.env.CODEX_BIN;
    // Empty PATH so a stray `codex` on the machine cannot satisfy the probe.
    process.env.PATH = '';
    try {
      const probe = await probeLiveCodexEnvironment({
        preferredPath: '/nonexistent/codex-binary',
        extraSearchPaths: [],
      });
      expect(probe.liveCat02Verdict).toBe('INCONCLUSIVE');
      expect(probe.binary).toBeNull();
      expect(probe.canObserveModelFacingCatalog).toBe(false);
      expect(probe.blockers).toContain('missing_codex_binary');
      expect(probe.blockers).not.toContain('host_facing_observe_unimplemented');
    } finally {
      if (prevBin === undefined) delete process.env.CODEX_BIN;
      else process.env.CODEX_BIN = prevBin;
      process.env.PATH = prevPath;
    }
  });
});

describe('catalog race emits gates', () => {
  it('broken-overwrite-host result includes gates and FAIL verdict', async () => {
    const result = await runCatalogRaceB({ host: 'broken-overwrite-host', seed: 92831 });
    expect(result.gates.detect).toBe('detected');
    expect(result.gates.trigger).toBe('triggered');
    expect(result.verdict).toBe('FAIL');
    expect(result.hostFacingCatalog).toBe('experimental_control');
  });

  it('refreshing-host does not report stale overwrite detection', async () => {
    const result = await runCatalogRaceB({ host: 'refreshing-host', seed: 92831 });
    expect(result.gates.trigger).toBe('not_triggered');
    expect(result.observation.staleOverwriteDetected).toBe(false);
  });
});
