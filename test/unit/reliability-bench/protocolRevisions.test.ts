import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectRunProvenance,
  evaluateObservationSufficiency,
  extractInitializeRecordFromEvents,
  extractInitializeRecordFromJsonl,
  inferNotificationMechanism,
  LEGACY_PROTOCOL_REVISIONS,
  runLegacyRevisionScenarioB,
  runProtocol20260728Scenario,
} from '../../../packages/reliability-bench/src/index';

describe('A2 run provenance & observation grading', () => {
  it('extracts initialize requested/negotiated protocolVersion from events and JSONL', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-prov-'));
    try {
      const events = [
        { type: 'server.start', seedMs: 1 },
        {
          type: 'mcp.initialize',
          requestedProtocolVersion: '2025-11-25',
          negotiatedProtocolVersion: '2025-06-18',
          clientInfo: { name: 'codex-mcp', version: '0.174.0' },
        },
        { type: 'server.notify', notification: 'notifications/tools/list_changed' },
      ];
      const rec = extractInitializeRecordFromEvents(events);
      expect(rec.requestedProtocolVersion).toBe('2025-11-25');
      expect(rec.negotiatedProtocolVersion).toBe('2025-06-18');
      expect(rec.clientInfo?.name).toBe('codex-mcp');

      const jsonlPath = path.join(tmp, 'events.jsonl');
      fs.writeFileSync(jsonlPath, events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
      const recFile = extractInitializeRecordFromJsonl(jsonlPath);
      expect(recFile.negotiatedProtocolVersion).toBe('2025-06-18');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('infers notification mechanism cleanly across legacy vs 2026-07-28 revisions', () => {
    expect(
      inferNotificationMechanism({
        protocolRevision: '2026-07-28',
        subscriptionRequested: true,
        subscriptionAcknowledged: true,
        notifySent: true,
      }),
    ).toBe('subscriptions_listen_2026_07_28');
    expect(
      inferNotificationMechanism({
        protocolRevision: '2026-07-28',
        subscriptionRequested: false,
        subscriptionAcknowledged: false,
        notifySent: false,
      }),
    ).toBe('none');
    expect(
      inferNotificationMechanism({
        protocolRevision: '2025-11-25',
        notifySent: true,
      }),
    ).toBe('legacy_tools_list_changed');
  });

  it('grades insufficient observation as INCONCLUSIVE rather than PASS or FAIL', () => {
    const noSurface = evaluateObservationSufficiency({
      reachAckComplete: true,
      notificationSent: true,
      notificationMechanism: 'legacy_tools_list_changed',
      protocolRevision: '2025-11-25',
      observedTargetSurface: false,
    });
    expect(noSurface.sufficient).toBe(false);
    expect(noSurface.reason).toBe('target_observation_surface_missing');

    const noAck2026 = evaluateObservationSufficiency({
      reachAckComplete: true,
      notificationSent: true,
      notificationMechanism: 'subscriptions_listen_2026_07_28',
      protocolRevision: '2026-07-28',
      subscriptionAcknowledged: false,
      observedTargetSurface: true,
    });
    expect(noAck2026.sufficient).toBe(false);
    expect(noAck2026.reason).toBe('client_did_not_subscribe_or_missing_subscriptions_acknowledged');

    const noNotify = evaluateObservationSufficiency({
      reachAckComplete: true,
      notificationSent: false,
      notificationMechanism: 'legacy_tools_list_changed',
      protocolRevision: '2025-11-25',
      observedTargetSurface: true,
    });
    expect(noNotify.sufficient).toBe(false);
    expect(noNotify.reason).toBe('notification_delivery_not_proven');

    const prov = collectRunProvenance({
      clientName: 'codex',
      clientVersion: '0.174.0',
      clientFlags: ['--enable', 'mcp_tool_list_changed'],
      transport: 'stdio',
      negotiatedProtocolRevision: '2025-11-25',
      notificationMechanism: 'legacy_tools_list_changed',
      scheduleId: 'MCP-002-B',
      seed: 1,
      observationSurface: 'thread_scoped_status',
      observedModelFacing: false,
      rawLogCaptured: true,
      verdict: 'INCONCLUSIVE',
      inconclusiveReason: 'target_observation_surface_missing',
    });
    expect(prov.os).toBe(process.platform);
    expect(prov.arch).toBe(process.arch);
    expect(prov.inconclusiveReason).toBe('target_observation_surface_missing');
    expect(prov.mcpSdkVersion).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('A3 protocol-revision explicit harness', () => {
  it.each(LEGACY_PROTOCOL_REVISIONS)(
    'verifies legacy revision %s: Guard OFF fails Scenario B, Guard ON passes',
    async (rev) => {
      const off = await runLegacyRevisionScenarioB({
        revision: rev,
        guardMode: 'off',
        serverAdvertisesListChanged: true,
      });
      expect(off.negotiatedRevision).toBe(rev);
      expect(off.notificationDelivered).toBe(true);
      expect(off.finalClientTools).not.toContain('gamma');
      expect(off.verdict).toBe('FAIL');
      expect(off.classification).toBe('stale_catalog_defect');

      const on = await runLegacyRevisionScenarioB({
        revision: rev,
        guardMode: 'on',
        serverAdvertisesListChanged: true,
      });
      expect(on.negotiatedRevision).toBe(rev);
      expect(on.notificationDelivered).toBe(true);
      expect(on.finalClientTools).toContain('gamma');
      expect(on.reListIssued).toBe(true);
      expect(on.verdict).toBe('PASS');
      expect(on.classification).toBe('guard_mitigated_race');
    },
  );

  it('classifies legacy revision run as INCONCLUSIVE capability_or_setup_limitation when server does not advertise listChanged', async () => {
    const res = await runLegacyRevisionScenarioB({
      revision: '2025-11-25',
      guardMode: 'on',
      serverAdvertisesListChanged: false,
    });
    expect(res.verdict).toBe('INCONCLUSIVE');
    expect(res.classification).toBe('capability_or_setup_limitation');
    expect(res.notificationDelivered).toBe(false);
  });

  it('verifies 2026-07-28 subscriptions/listen + server/discover CacheableResult for Scenario B (Guard OFF fails, Guard ON passes)', async () => {
    const off = await runProtocol20260728Scenario({
      scenario: 'B',
      guardMode: 'off',
      optInToolsListChanged: true,
    });
    expect(off.negotiatedRevision).toBe('2026-07-28');
    expect(off.discoverySupported).toBe(true);
    expect(off.subscriptionRequested).toBe(true);
    expect(off.subscriptionAcknowledged).toBe(true);
    expect(off.subscriptionId).toBeTruthy();
    expect(off.ackPrecededNotifications).toBe(true);
    expect(off.notificationDelivered).toBe(true);
    expect(off.cacheableMetadataPresent).toBe(true);
    expect(off.specViolations).toEqual([]);
    expect(off.verdict).toBe('FAIL');

    const on = await runProtocol20260728Scenario({
      scenario: 'B',
      guardMode: 'on',
      optInToolsListChanged: true,
    });
    expect(on.negotiatedRevision).toBe('2026-07-28');
    expect(on.subscriptionRequested).toBe(true);
    expect(on.subscriptionAcknowledged).toBe(true);
    expect(on.ackPrecededNotifications).toBe(true);
    expect(on.notificationDelivered).toBe(true);
    expect(on.finalClientTools).toContain('gamma');
    expect(on.specViolations).toEqual([]);
    expect(on.verdict).toBe('PASS');
  });

  it('verifies 2026-07-28 subscriptions/listen Scenario C passes and grades non-opt-in as INCONCLUSIVE', async () => {
    const cOn = await runProtocol20260728Scenario({
      scenario: 'C',
      guardMode: 'on',
      optInToolsListChanged: true,
    });
    expect(cOn.verdict).toBe('PASS');
    expect(cOn.finalClientTools).toContain('gamma');
    expect(cOn.reListIssued).toBe(true);

    const noOptIn = await runProtocol20260728Scenario({
      scenario: 'B',
      guardMode: 'on',
      optInToolsListChanged: false,
    });
    expect(noOptIn.subscriptionRequested).toBe(false);
    expect(noOptIn.notificationDelivered).toBe(false);
    expect(noOptIn.verdict).toBe('INCONCLUSIVE');
    expect(noOptIn.classification).toBe('capability_or_setup_limitation');
  });

  it('catches 2026-07-28 subscription protocol violations (notify_before_ack, wrong_subscription_id, unsolicited)', async () => {
    const beforeAck = await runProtocol20260728Scenario({
      scenario: 'B',
      guardMode: 'on',
      optInToolsListChanged: true,
      serverFault: 'notify_before_ack',
    });
    expect(beforeAck.ackPrecededNotifications).toBe(false);
    expect(beforeAck.verdict).toBe('FAIL');
    expect(beforeAck.classification).toBe('spec_violation');

    const wrongId = await runProtocol20260728Scenario({
      scenario: 'B',
      guardMode: 'on',
      optInToolsListChanged: true,
      serverFault: 'wrong_subscription_id',
    });
    expect(wrongId.verdict).toBe('FAIL');
    expect(wrongId.specViolations.some((v) => v.includes('subscriptionId'))).toBe(true);

    const unsolicited = await runProtocol20260728Scenario({
      scenario: 'B',
      guardMode: 'on',
      optInToolsListChanged: false,
      serverFault: 'unsolicited_when_unsubscribed',
    });
    expect(unsolicited.verdict).toBe('FAIL');
    expect(unsolicited.classification).toBe('spec_violation');
  });
});
