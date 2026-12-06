/**
 * Workstream A3: Explicit MCP Protocol Revision Coverage
 *
 * Tests BOTH:
 *   1. Legacy / initialize-based revisions (`2024-11-05`, `2025-03-26`,
 *      `2025-06-18`, `2025-11-25`) using real `@modelcontextprotocol/sdk` Client/Server
 *      over `InMemoryTransport` while recording exact negotiated `protocolVersion`
 *      and `capabilities.tools.listChanged`.
 *   2. `2026-07-28` MCP specification (`subscriptions/listen` opt-in stream,
 *      `notifications/subscriptions/acknowledged`, `io.modelcontextprotocol/subscriptionId`,
 *      `server/discover`, `CacheableResult` `ttlMs`/`cacheScope`, stateless `_meta`).
 *
 * Enforces the A3 pass gate: every notification-based result MUST prove
 * revision negotiation, mechanism opt-in/ack, notification delivery, and
 * subsequent list request — else classification is `capability_or_setup_limitation`
 * / `INCONCLUSIVE`, never attributed as a host catalog bug.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { GuardedCatalogClient, type GuardMode } from '../policies/catalogGuardProxy';

export const LEGACY_PROTOCOL_REVISIONS = [
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
] as const;

export type LegacyProtocolRevision = (typeof LEGACY_PROTOCOL_REVISIONS)[number];
export type TestedProtocolRevision = LegacyProtocolRevision | '2026-07-28';

export interface ProtocolRevisionResult {
  protocolRevision: TestedProtocolRevision;
  negotiatedRevision: string | null;
  notificationMechanism: 'legacy_tools_list_changed' | 'subscriptions_listen_2026_07_28' | 'none';
  guardMode: GuardMode;
  discoverySupported: boolean;
  listChangedCapabilityAdvertised: boolean;
  subscriptionRequested: boolean;
  subscriptionAcknowledged: boolean;
  subscriptionId: string | number | null;
  ackPrecededNotifications: boolean;
  subscriptionIdsMatched: boolean;
  notificationDelivered: boolean;
  reListIssued: boolean;
  toolsListCount: number;
  cacheableMetadataPresent: boolean;
  finalClientTools: string[];
  oracleTools: string[];
  specViolations: string[];
  verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE';
  classification:
    | 'target_behaved_correctly'
    | 'guard_mitigated_race'
    | 'stale_catalog_defect'
    | 'spec_violation'
    | 'capability_or_setup_limitation';
}

function makeTool(name: string): Tool {
  return {
    name,
    description: `fixture tool ${name}`,
    inputSchema: { type: 'object', properties: {} },
  };
}

/**
 * Drive Scenario B (held initial tools/list + mutation + notify + late stale return)
 * under an explicitly negotiated legacy MCP revision (`2024-11-05`..`2025-11-25`).
 */
export async function runLegacyRevisionScenarioB(opts: {
  revision: LegacyProtocolRevision;
  guardMode: GuardMode;
  serverAdvertisesListChanged?: boolean;
  clientHandlesListChanged?: boolean;
}): Promise<ProtocolRevisionResult> {
  const advertiseListChanged = opts.serverAdvertisesListChanged ?? true;
  const handleNotify = opts.clientHandlesListChanged ?? true;

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  let negotiatedRevision: string | null = null;
  let serverTools = ['alpha', 'beta'];
  let listCount = 0;
  let notificationDelivered = false;
  let reListIssued = false;
  let resolveHold!: () => void;
  let signalListStarted!: () => void;
  const listStartedPromise = new Promise<void>((r) => {
    signalListStarted = r;
  });
  const holdPromise = new Promise<void>((r) => {
    resolveHold = r;
  });

  // Wire-tap the transport to request the exact legacy revision and record
  // the exact server-negotiated protocolVersion.
  const origClientSend = clientTransport.send.bind(clientTransport);
  clientTransport.send = async (msg, sendOpts) => {
    const m = msg as { method?: string; params?: Record<string, unknown> };
    if (m.method === 'initialize' && m.params) {
      m.params.protocolVersion = opts.revision;
    }
    return origClientSend(msg, sendOpts);
  };
  const origServerSend = serverTransport.send.bind(serverTransport);
  serverTransport.send = async (msg, sendOpts) => {
    const m = msg as {
      id?: unknown;
      method?: string;
      result?: { protocolVersion?: string };
    };
    if (m.result?.protocolVersion) {
      negotiatedRevision = m.result.protocolVersion;
    }
    if (m.method === 'notifications/tools/list_changed') {
      notificationDelivered = true;
    }
    return origServerSend(msg, sendOpts);
  };

  const server = new Server(
    { name: `rev-fixture-${opts.revision}`, version: '0.1.0' },
    { capabilities: { tools: advertiseListChanged ? { listChanged: true } : {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    listCount += 1;
    const seq = listCount;
    const snap = [...serverTools];
    if (seq === 1) {
      signalListStarted();
      await holdPromise;
      return { tools: snap.map(makeTool) };
    }
    reListIssued = true;
    return { tools: serverTools.map(makeTool) };
  });
  server.setRequestHandler(CallToolRequestSchema, async (req) => ({
    content: [{ type: 'text', text: `ok:${req.params.name}` }],
    isError: false,
  }));

  let guarded: GuardedCatalogClient | null = null;
  let naiveTools: string[] = [];
  let notifyPromise: Promise<void> | null = null;

  const client = new Client(
    { name: 'rev-test-client', version: '0.1.0' },
    {
      capabilities: {},
      ...(handleNotify
        ? {
            listChanged: {
              tools: {
                autoRefresh: false,
                debounceMs: 0,
                onChanged: () => {
                  if (guarded) {
                    guarded.notifyChanged();
                    notifyPromise = guarded.reconcile().then(() => undefined);
                  } else {
                    notifyPromise = client.listTools().then((r) => {
                      naiveTools = (r.tools ?? []).map((t) => t.name).sort();
                    });
                  }
                },
              },
            },
          }
        : {}),
    },
  );
  if (opts.guardMode === 'on') {
    guarded = new GuardedCatalogClient(client);
  }

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  try {
    const caps = client.getServerCapabilities();
    const listChangedCap = Boolean(caps?.tools?.listChanged);

    const startGen = guarded ? guarded.getGeneration() : 0;
    const initialListPromise = client.listTools().then((r) => {
      const names = (r.tools ?? []).map((t) => t.name).sort();
      if (guarded) {
        guarded.tryCommit(guarded.getEpoch(), startGen, r.tools ?? []);
      } else {
        naiveTools = names;
      }
      return names;
    });

    await listStartedPromise;
    serverTools = ['alpha', 'beta', 'gamma'];
    if (listChangedCap) {
      await server.sendToolListChanged();
    }
    await new Promise((r) => setTimeout(r, 30));
    resolveHold();

    await initialListPromise;
    if (notifyPromise) await notifyPromise;

    const finalTools = guarded ? guarded.getCommittedTools() : naiveTools;
    const oracleTools = [...serverTools].sort();

    if (
      !listChangedCap ||
      !handleNotify ||
      !notificationDelivered ||
      negotiatedRevision !== opts.revision
    ) {
      return {
        protocolRevision: opts.revision,
        negotiatedRevision,
        notificationMechanism: listChangedCap ? 'legacy_tools_list_changed' : 'none',
        guardMode: opts.guardMode,
        discoverySupported: true,
        listChangedCapabilityAdvertised: listChangedCap,
        subscriptionRequested: false,
        subscriptionAcknowledged: false,
        subscriptionId: null,
        ackPrecededNotifications: true,
        subscriptionIdsMatched: true,
        notificationDelivered,
        reListIssued,
        toolsListCount: listCount,
        cacheableMetadataPresent: false,
        finalClientTools: finalTools,
        oracleTools,
        specViolations: [],
        verdict: 'INCONCLUSIVE',
        classification: 'capability_or_setup_limitation',
      };
    }

    const converged = finalTools.join(',') === oracleTools.join(',');
    return {
      protocolRevision: opts.revision,
      negotiatedRevision,
      notificationMechanism: 'legacy_tools_list_changed',
      guardMode: opts.guardMode,
      discoverySupported: true,
      listChangedCapabilityAdvertised: listChangedCap,
      subscriptionRequested: false,
      subscriptionAcknowledged: false,
      subscriptionId: null,
      ackPrecededNotifications: true,
      subscriptionIdsMatched: true,
      notificationDelivered,
      reListIssued,
      toolsListCount: listCount,
      cacheableMetadataPresent: false,
      finalClientTools: finalTools,
      oracleTools,
      specViolations: [],
      verdict: converged ? 'PASS' : 'FAIL',
      classification: converged
        ? opts.guardMode === 'on'
          ? 'guard_mitigated_race'
          : 'target_behaved_correctly'
        : 'stale_catalog_defect',
    };
  } finally {
    await client.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}

interface JsonRpcWireMessage {
  jsonrpc: '2.0';
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/**
 * Drive the `2026-07-28` MCP specification stateless `server/discover` +
 * `subscriptions/listen` + `notifications/subscriptions/acknowledged` +
 * `CacheableResult` (`ttlMs`, `cacheScope`) flow over an in-memory JSON-RPC link.
 */
export async function runProtocol20260728Scenario(opts: {
  guardMode: GuardMode;
  optInToolsListChanged?: boolean;
  serverFault?:
    | 'none'
    | 'notify_before_ack'
    | 'wrong_subscription_id'
    | 'unsolicited_when_unsubscribed';
  scenario?: 'B' | 'C';
}): Promise<ProtocolRevisionResult> {
  const optIn = opts.optInToolsListChanged ?? true;
  const serverFault = opts.serverFault ?? 'none';
  const scenario = opts.scenario ?? 'B';

  const specViolations: string[] = [];
  let serverTools = ['alpha', 'beta'];
  let negotiatedRevision: string | null = null;
  let discoverySupported = false;
  let listChangedAdvertised = false;
  let subscriptionRequested = false;
  let subscriptionAcknowledged = false;
  let ackPrecededNotifications = true;
  let subscriptionIdsMatched = true;
  let notificationDelivered = false;
  let reListIssued = false;
  let toolsListCount = 0;
  let cacheableMetadataPresent = true;
  let activeSubId: string | number | null = null;

  let clientGen = 0;
  let committedGen = 0;
  let clientCatalog: string[] = [];
  let list1HoldResolve: (() => void) | null = null;
  let list1StartedResolve: (() => void) | null = null;
  const list1Started = new Promise<void>((r) => {
    list1StartedResolve = r;
  });

  const pendingClientReqs = new Map<
    string | number,
    { resolve: (res: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();
  let nextReqId = 1;
  let refreshPromise: Promise<void> | null = null;

  const deliverToClient = (msg: JsonRpcWireMessage): void => {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const w = pendingClientReqs.get(msg.id);
      if (w) {
        pendingClientReqs.delete(msg.id);
        if (msg.error) w.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        else w.resolve(msg.result ?? {});
      }
      return;
    }

    const meta = (msg.params?._meta ?? {}) as Record<string, unknown>;
    const msgSubId = meta['io.modelcontextprotocol/subscriptionId'];

    if (msg.method === 'notifications/subscriptions/acknowledged') {
      if (activeSubId !== null && msgSubId === activeSubId) {
        const acked = (msg.params?.notifications ?? {}) as Record<string, unknown>;
        subscriptionAcknowledged = acked.toolsListChanged === true;
      } else {
        subscriptionIdsMatched = false;
        specViolations.push(
          `ack subscriptionId mismatch: got=${String(msgSubId)} expected=${String(activeSubId)}`,
        );
      }
      return;
    }

    if (msg.method === 'notifications/tools/list_changed') {
      notificationDelivered = true;
      if (!subscriptionRequested) {
        specViolations.push(
          'server emitted notifications/tools/list_changed without client opt-in',
        );
      }
      if (!subscriptionAcknowledged) {
        ackPrecededNotifications = false;
        specViolations.push(
          'notifications/tools/list_changed arrived before subscriptions/acknowledged',
        );
      }
      if (activeSubId !== null && msgSubId !== activeSubId) {
        subscriptionIdsMatched = false;
        specViolations.push(
          `notification subscriptionId mismatch: got=${String(msgSubId)} expected=${String(activeSubId)}`,
        );
      }

      if (opts.guardMode === 'on') {
        clientGen += 1;
      }
      const startGen = clientGen;
      refreshPromise = sendClientRequest('tools/list', {}).then((res) => {
        reListIssued = true;
        const incoming = Array.isArray(res.tools)
          ? (res.tools as Array<{ name: string }>).map((t) => t.name).sort()
          : [];
        if (opts.guardMode === 'on') {
          if (startGen >= committedGen && startGen === clientGen) {
            committedGen = startGen;
            clientCatalog = incoming;
          }
        } else {
          clientCatalog = incoming;
        }
      });
    }
  };

  const handleServerRequest = async (msg: JsonRpcWireMessage): Promise<void> => {
    const meta = (msg.params?._meta ?? {}) as Record<string, unknown>;
    const reqRev = meta['io.modelcontextprotocol/protocolVersion'];

    if (msg.method === 'server/discover') {
      deliverToClient({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          resultType: 'complete',
          ttlMs: 60_000,
          cacheScope: 'public',
          supportedProtocolVersions: ['2026-07-28', '2025-11-25'],
          capabilities: {
            tools: { listChanged: true },
            subscriptions: { toolsListChanged: true },
          },
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/serverInfo': {
              name: 'rev-2026-07-28-fixture',
              version: '0.1.0',
            },
          },
        },
      });
      return;
    }

    if (reqRev !== '2026-07-28') {
      deliverToClient({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32022, message: `UnsupportedProtocolVersion: ${String(reqRev)}` },
      });
      return;
    }

    if (msg.method === 'subscriptions/listen') {
      const reqFilter = (msg.params?.notifications ?? {}) as Record<string, unknown>;
      const wantsTools = reqFilter.toolsListChanged === true;
      if (wantsTools) {
        activeSubId = msg.id ?? null;
      }
      if (serverFault !== 'notify_before_ack') {
        deliverToClient({
          jsonrpc: '2.0',
          method: 'notifications/subscriptions/acknowledged',
          params: {
            _meta: { 'io.modelcontextprotocol/subscriptionId': msg.id },
            notifications: wantsTools ? { toolsListChanged: true } : {},
          },
        });
      }
      // Keep stream logical handle open; acknowledge completion immediately for test harness control.
      deliverToClient({
        jsonrpc: '2.0',
        id: msg.id,
        result: { resultType: 'complete', subscriptionActive: true },
      });
      return;
    }

    if (msg.method === 'tools/list') {
      toolsListCount += 1;
      const seq = toolsListCount;
      const snap = [...serverTools];
      if (seq === 1 && scenario === 'B') {
        list1StartedResolve?.();
        await new Promise<void>((r) => {
          list1HoldResolve = r;
        });
      }
      deliverToClient({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          resultType: 'complete',
          ttlMs: 5_000,
          cacheScope: 'private',
          tools: snap.map(makeTool),
          _meta: {
            'io.modelcontextprotocol/serverInfo': {
              name: 'rev-2026-07-28-fixture',
              version: '0.1.0',
            },
          },
        },
      });
    }
  };

  function sendClientRequest(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const id = nextReqId++;
    const fullParams = {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': {
          name: 'watchdog-2026-07-28-client',
          version: '0.1.0',
        },
      },
    };
    return new Promise((resolve, reject) => {
      pendingClientReqs.set(id, { resolve, reject });
      void handleServerRequest({ jsonrpc: '2.0', id, method, params: fullParams });
    });
  }

  // 1. Discover
  const discoverRes = await sendClientRequest('server/discover', {});
  const supported = Array.isArray(discoverRes.supportedProtocolVersions)
    ? (discoverRes.supportedProtocolVersions as string[])
    : [];
  discoverySupported = supported.includes('2026-07-28');
  negotiatedRevision = discoverySupported ? '2026-07-28' : null;
  const caps = (discoverRes.capabilities ?? {}) as {
    tools?: { listChanged?: boolean };
    subscriptions?: { toolsListChanged?: boolean };
  };
  listChangedAdvertised = Boolean(caps.tools?.listChanged && caps.subscriptions?.toolsListChanged);

  // 2. Opt in to subscriptions/listen if configured
  if (optIn) {
    subscriptionRequested = true;
    await sendClientRequest('subscriptions/listen', {
      notifications: { toolsListChanged: true },
    });
  }

  // 3. Issue tools/list#1, mutate server truth, emit notification per spec rules
  const listGen = clientGen;
  const initialListPromise = sendClientRequest('tools/list', {}).then((res) => {
    if (res.resultType !== 'complete' || typeof res.ttlMs !== 'number' || !res.cacheScope) {
      cacheableMetadataPresent = false;
    }
    const incoming = Array.isArray(res.tools)
      ? (res.tools as Array<{ name: string }>).map((t) => t.name).sort()
      : [];
    if (opts.guardMode === 'on') {
      if (listGen >= committedGen && listGen === clientGen) {
        committedGen = listGen;
        clientCatalog = incoming;
      }
    } else {
      clientCatalog = incoming;
    }
  });

  if (scenario === 'B') {
    await list1Started;
  } else {
    await initialListPromise;
  }

  serverTools = ['alpha', 'beta', 'gamma'];

  const shouldEmitNotify =
    (subscriptionRequested && activeSubId !== null) ||
    serverFault === 'unsolicited_when_unsubscribed';
  if (shouldEmitNotify) {
    const emittedSubId =
      serverFault === 'wrong_subscription_id'
        ? typeof activeSubId === 'number'
          ? activeSubId + 999
          : 'wrong-sub'
        : activeSubId;
    deliverToClient({
      jsonrpc: '2.0',
      method: 'notifications/tools/list_changed',
      params: {
        _meta: { 'io.modelcontextprotocol/subscriptionId': emittedSubId },
      },
    });
    if (serverFault === 'notify_before_ack') {
      deliverToClient({
        jsonrpc: '2.0',
        method: 'notifications/subscriptions/acknowledged',
        params: {
          _meta: { 'io.modelcontextprotocol/subscriptionId': activeSubId },
          notifications: { toolsListChanged: true },
        },
      });
    }
  }

  await new Promise((r) => setTimeout(r, 20));
  if (scenario === 'B') {
    (list1HoldResolve as (() => void) | null)?.();
    await initialListPromise;
  }
  if (refreshPromise) await refreshPromise;

  const oracleTools = [...serverTools].sort();

  if (specViolations.length > 0) {
    return {
      protocolRevision: '2026-07-28',
      negotiatedRevision,
      notificationMechanism: subscriptionAcknowledged ? 'subscriptions_listen_2026_07_28' : 'none',
      guardMode: opts.guardMode,
      discoverySupported,
      listChangedCapabilityAdvertised: listChangedAdvertised,
      subscriptionRequested,
      subscriptionAcknowledged,
      subscriptionId: activeSubId,
      ackPrecededNotifications,
      subscriptionIdsMatched,
      notificationDelivered,
      reListIssued,
      toolsListCount,
      cacheableMetadataPresent,
      finalClientTools: clientCatalog,
      oracleTools,
      specViolations,
      verdict: 'FAIL',
      classification: 'spec_violation',
    };
  }

  if (!optIn || !subscriptionAcknowledged || !notificationDelivered) {
    return {
      protocolRevision: '2026-07-28',
      negotiatedRevision,
      notificationMechanism: 'none',
      guardMode: opts.guardMode,
      discoverySupported,
      listChangedCapabilityAdvertised: listChangedAdvertised,
      subscriptionRequested,
      subscriptionAcknowledged,
      subscriptionId: activeSubId,
      ackPrecededNotifications,
      subscriptionIdsMatched,
      notificationDelivered,
      reListIssued,
      toolsListCount,
      cacheableMetadataPresent,
      finalClientTools: clientCatalog,
      oracleTools,
      specViolations,
      verdict: 'INCONCLUSIVE',
      classification: 'capability_or_setup_limitation',
    };
  }

  const converged = clientCatalog.join(',') === oracleTools.join(',');
  return {
    protocolRevision: '2026-07-28',
    negotiatedRevision,
    notificationMechanism: 'subscriptions_listen_2026_07_28',
    guardMode: opts.guardMode,
    discoverySupported,
    listChangedCapabilityAdvertised: listChangedAdvertised,
    subscriptionRequested,
    subscriptionAcknowledged,
    subscriptionId: activeSubId,
    ackPrecededNotifications,
    subscriptionIdsMatched,
    notificationDelivered,
    reListIssued,
    toolsListCount,
    cacheableMetadataPresent,
    finalClientTools: clientCatalog,
    oracleTools,
    specViolations,
    verdict: converged ? 'PASS' : 'FAIL',
    classification: converged
      ? opts.guardMode === 'on'
        ? 'guard_mitigated_race'
        : 'target_behaved_correctly'
      : 'stale_catalog_defect',
  };
}
