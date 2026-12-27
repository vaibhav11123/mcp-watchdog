import { describe, expect, it } from 'vitest';
import type { InitialFault } from '../../../packages/reliability-bench/src/fleetDoctor/manifest';
import type { ControllerEvent } from '../../../packages/reliability-bench/src/fleetDoctor/oracle/history';
import {
  REPRODUCTION_CAMPAIGN_SEED,
  REPRODUCTION_SET,
  compareFingerprints,
  digestOf,
  formatDifferences,
  manifestFor,
  readGolden,
  scheduleFingerprint,
  type RunFingerprint,
} from '../../../packages/reliability-bench/src/fleetDoctor/reproduction';
import { replayEpisodes } from './reproductionReplay';

const golden = readGolden();

describe('FD-G02 reproduction from seed', () => {
  it('pins the reproduction set, and the golden digests match its content', () => {
    expect(golden.campaign_seed).toBe(REPRODUCTION_CAMPAIGN_SEED);
    expect(golden.episodes.map(({ split, family, index }) => ({ split, family, index }))).toEqual(
      REPRODUCTION_SET,
    );
    for (const { fingerprint: fp } of golden.episodes) {
      expect(digestOf(fp.schedule), fp.episode_id).toBe(fp.digests.schedule);
      expect(digestOf(fp.injections), fp.episode_id).toBe(fp.digests.injections);
      expect(digestOf(fp.verdict), fp.episode_id).toBe(fp.digests.verdict);
    }
  });

  it('regenerates every manifest from its seed', () => {
    for (const entry of golden.episodes) {
      const manifest = manifestFor(entry);
      expect(manifest.manifest_digest, manifest.episode_id).toBe(entry.fingerprint.manifest_digest);
      expect(manifestFor(entry, REPRODUCTION_CAMPAIGN_SEED + 1).manifest_digest).not.toBe(
        manifest.manifest_digest,
      );
    }
  });

  it('covers S1-S5, F1-F7, every development B1 change and both filesystem pins', () => {
    const manifests = REPRODUCTION_SET.map((ref) => manifestFor(ref));
    expect(new Set(manifests.map((m) => m.scenario_family)).size).toBe(5);
    expect(new Set(manifests.flatMap((m) => m.initial_faults.map((f) => f.fault_id)))).toEqual(
      new Set(['F1', 'F2', 'F3', 'F4', 'F6']),
    );
    expect(manifests.flatMap((m) => m.incident_set.map((i) => i.fault_id))).toContain('F5');
    for (const m of manifests) {
      const controls = Object.values(m.expected_final_state).filter((s) => s.healthy);
      expect(controls.length, `${m.episode_id} F7 controls`).toBeGreaterThanOrEqual(2);
    }
    expect(
      manifests.some((m) => Object.values(m.expected_final_state).every((s) => s.healthy)),
    ).toBe(true);
    expect(
      new Set(manifests.flatMap((m) => m.stratum.fault_combination.split('/')[1] ?? [])),
    ).toEqual(
      new Set([
        'catalog_restore',
        'roots_widen',
        'catalog_add_notify',
        'roots_narrow',
        'process_restart',
      ]),
    );
    expect(
      new Set(
        manifests.flatMap((m) =>
          m.connections_spec
            .filter((c) => c.server_fixture === 'server-filesystem')
            .map((c) => c.server_version),
        ),
      ),
    ).toEqual(new Set(['2.5.0', '2.6.0']));
  });

  it('fingerprints phases, not times, and keeps only scheduled exit codes', () => {
    const manifest = manifestFor({ split: 'development', family: 'S4', index: 0 });
    const f1 = manifest.initial_faults.find(
      (f): f is Extract<InitialFault, { fault_id: 'F1' }> => f.fault_id === 'F1',
    )!;
    const crashed = f1.connection_id;
    const other = manifest.connections_spec.find((c) => c.connection_id !== crashed)!.connection_id;
    const base = { schema: 'fleet-controller-event/v1' as const };
    const history = (shift: number, stopCode: number | null): ControllerEvent[] => [
      { ...base, seq: 1, t_ms: 0, kind: 'episode_start', episode_id: 'x', manifest_digest: 'd' },
      {
        ...base,
        seq: 2,
        t_ms: 3 + shift,
        kind: 'process',
        connection_id: crashed,
        server_instance_id: `${crashed}#g1`,
        event: 'exited',
        exit_code: f1.exit_code,
        signal: null,
      },
      { ...base, seq: 3, t_ms: 10 + shift, kind: 'barrier', barrier: 'B0' },
      {
        ...base,
        seq: 4,
        t_ms: 40 + shift,
        kind: 'process',
        connection_id: other,
        server_instance_id: `${other}#g1`,
        event: 'exited',
        exit_code: stopCode,
        signal: stopCode === null ? 'SIGTERM' : null,
      },
    ];
    const linux = scheduleFingerprint(manifest, history(0, null));
    const windows = scheduleFingerprint(manifest, history(250, 1));
    expect(windows).toEqual(linux);
    expect(linux.connections[crashed]).toEqual([
      {
        kind: 'process',
        at: 'start',
        event: 'exited',
        server_instance_id: `${crashed}#g1`,
        scheduled_exit_code: f1.exit_code,
      },
    ]);
    expect(linux.connections[other]).toEqual([
      {
        kind: 'process',
        at: 'B0',
        event: 'exited',
        server_instance_id: `${other}#g1`,
        scheduled_exit_code: null,
      },
    ]);

    const late = history(0, null);
    late[1] = { ...late[1], seq: 5 };
    expect(scheduleFingerprint(manifest, late).connections[crashed][0]).toMatchObject({
      at: 'B0',
    });
  });

  it('names the field that diverged, with expected and actual values', () => {
    const fp = golden.episodes.find(
      (e) => e.fingerprint.episode_id === 'fleet-dev-S5-04',
    )!.fingerprint;
    const clone = (): RunFingerprint => JSON.parse(JSON.stringify(fp)) as RunFingerprint;
    expect(compareFingerprints(fp, clone())).toEqual([]);

    const [cid, entries] = Object.entries(fp.schedule.connections).find(([, l]) =>
      l.some((e) => e.kind === 'snapshot' && e.at === 'B2' && e.state.access.effective !== null),
    )!;
    const i = entries.findIndex((e) => e.kind === 'snapshot' && e.at === 'B2');
    const widened = clone();
    const snap = widened.schedule.connections[cid][i] as {
      state: { access: { effective: string[] } };
    };
    const before = snap.state.access.effective[0];
    snap.state.access.effective[0] = 'ws';
    const diffs = compareFingerprints(fp, widened);
    expect(diffs).toEqual([
      {
        part: 'schedule',
        path: `schedule.connections.${cid}[${i}].state.access.effective[0]`,
        expected: before,
        actual: 'ws',
      },
    ]);
    expect(formatDifferences(fp.episode_id, diffs)).toBe(
      `fleet-dev-S5-04 schedule.connections.${cid}[${i}].state.access.effective[0]: ` +
        `expected ${JSON.stringify(before)}, got "ws"`,
    );

    const dropped = clone();
    const [icid, records] = Object.entries(dropped.injections).find(([, l]) => l.length > 0)!;
    const last = records.length - 1;
    (records as unknown[]).pop();
    expect(compareFingerprints(fp, dropped)).toEqual([
      {
        part: 'injections',
        path: `injections.${icid}[${last}]`,
        expected: fp.injections[icid][last],
        actual: undefined,
      },
    ]);
    expect(formatDifferences(fp.episode_id, compareFingerprints(fp, dropped))).toContain(
      ', got (absent)',
    );
    expect(compareFingerprints(fp, dropped, ['schedule', 'verdict'])).toEqual([]);

    const verdictChanged = clone();
    (verdictChanged.verdict as { healthy_at_b2: string[] }).healthy_at_b2.pop();
    expect(compareFingerprints(fp, verdictChanged)[0]).toMatchObject({
      part: 'verdict',
      path: `verdict.healthy_at_b2[${fp.verdict!.healthy_at_b2.length - 1}]`,
    });
  });
});

replayEpisodes(golden, ['S1', 'S2', 'S3']);
