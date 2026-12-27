import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { McpServerConfig } from '../../src/config-core';
import {
  CATALOG_MAX_PAGES,
  ServerMonitor,
  type MonitorClient,
  type MonitorClientFactory,
  type ServerStatus,
} from '../../src/monitor';
import type { MonitorOptions } from '../../src/options';

const catalogFixture = path.join(__dirname, '../../mcp-watchdog-test/fixtures/catalog-server.js');
const stdioConfig: McpServerConfig = { type: 'stdio', command: 'echo', args: [] };

const OPTIONS: MonitorOptions = {
  probeMode: 'interval',
  pingIntervalMs: 30_000,
  pingTimeoutMs: 5000,
  maxRetries: 0,
  initialBackoffMs: 1000,
  backoffMultiplier: 1.5,
  maxBackoffMs: 30_000,
  jitterRand: () => 0.5,
};

const noTimers = {
  setTimeout: (() => 0) as unknown as typeof setTimeout,
  clearTimeout: (() => {}) as typeof clearTimeout,
  now: () => Date.UTC(2026, 11, 27, 12, 0, 0),
};

const TOOL_PAGES = [
  {
    tools: [
      { name: 'read', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
      { name: 'write', inputSchema: { type: 'object' }, annotations: { destructiveHint: true } },
    ],
    nextCursor: 'p2',
  },
  { tools: [{ name: 'other', inputSchema: { type: 'object' } }] },
];

/** Mimics the SDK client: initialize hands the negotiated version to the transport. */
function sdkLikeClient(overrides: Partial<MonitorClient> = {}): MonitorClient {
  return {
    connect: async (transport) => {
      (transport as { setProtocolVersion?: (v: string) => void }).setProtocolVersion?.(
        '2025-11-25',
      );
    },
    ping: async () => {},
    listTools: vi.fn(async (params?: { cursor?: string }) =>
      params?.cursor === 'p2' ? TOOL_PAGES[1]! : TOOL_PAGES[0]!,
    ),
    listResources: vi.fn(async () => ({ resources: [{ uri: 'a' }, { uri: 'b' }, { uri: 'c' }] })),
    listPrompts: vi.fn(async () => {
      throw new Error('prompts exploded');
    }),
    getServerVersion: vi.fn(() => ({ name: 'mock-server', version: '9.9.9' })),
    getServerCapabilities: vi.fn(() => ({ tools: {}, resources: {}, prompts: {} })),
    close: async () => {},
    ...overrides,
  };
}

async function probeOnce(
  client: MonitorClient,
  options: Partial<MonitorOptions>,
  transport: object = {},
): Promise<ServerStatus> {
  const statuses: ServerStatus[] = [];
  const factory: MonitorClientFactory = () => ({ client, transport });
  const monitor = new ServerMonitor(
    'cat',
    stdioConfig,
    { ...OPTIONS, ...options },
    (s) => statuses.push(s),
    () => {},
    noTimers,
    factory,
  );
  await monitor.start();
  return statuses.at(-1)!;
}

describe('ServerMonitor catalog capture', () => {
  it('default path: no catalog, no extra requests', async () => {
    const client = sdkLikeClient();
    const status = await probeOnce(client, {});
    expect(status.state).toBe('healthy');
    expect('catalog' in status).toBe(false);
    expect(client.listTools).not.toHaveBeenCalled();
    expect(client.listResources).not.toHaveBeenCalled();
    expect(client.getServerCapabilities).not.toHaveBeenCalled();
    expect(client.getServerVersion).not.toHaveBeenCalled();
  });

  it('drift detection alone keeps a single unpaged tools/list and no catalog', async () => {
    const client = sdkLikeClient();
    const status = await probeOnce(client, { detectToolDrift: true });
    expect(client.listTools).toHaveBeenCalledTimes(1);
    expect(client.listTools).toHaveBeenCalledWith();
    expect(status.toolCount).toBe(2);
    expect('catalog' in status).toBe(false);
    expect(client.listResources).not.toHaveBeenCalled();
  });

  it('captureCatalog: every page, identity, negotiated version, resources and prompts', async () => {
    const client = sdkLikeClient();
    const original = vi.fn();
    const status = await probeOnce(
      client,
      { captureCatalog: 'summary' },
      { setProtocolVersion: original },
    );
    expect(status.state).toBe('healthy');
    expect(status.toolCount).toBe(3);
    expect(original).toHaveBeenCalledWith('2025-11-25');
    expect(client.listTools).toHaveBeenCalledTimes(2);
    expect(status.evidence?.listTools?.state).toBe('observed_success');
    const cat = status.catalog!;
    expect(cat.source).toBe('watchdog_probe');
    expect(cat.transport).toBe('stdio');
    expect(cat.server).toEqual({
      name: 'mock-server',
      version: '9.9.9',
      protocolVersion: '2025-11-25',
      capabilities: ['prompts', 'resources', 'tools'],
    });
    expect(cat.toolsListing).toEqual({ status: 'listed', count: 3, truncated: false });
    expect(cat.annotations).toMatchObject({ readOnly: 1, destructive: 1, unspecified: 1 });
    expect(cat.resources).toEqual({ status: 'listed', count: 3, truncated: false });
    expect(cat.prompts).toEqual({ status: 'failed', error: 'prompts exploded' });
    expect(cat.schemas).toBeUndefined();
  });

  it('records the version on transports without setProtocolVersion (stdio)', async () => {
    const transport: { setProtocolVersion?: unknown } = {};
    const status = await probeOnce(sdkLikeClient(), { captureCatalog: 'summary' }, transport);
    expect(status.catalog?.server.protocolVersion).toBe('2025-11-25');
    expect(typeof transport.setProtocolVersion).toBe('function');
  });

  it('schemas mode keeps full schemas; capabilities without tools skip tools/list', async () => {
    const withSchemas = await probeOnce(sdkLikeClient(), { captureCatalog: 'schemas' });
    expect(Object.keys(withSchemas.catalog!.schemas!)).toEqual(['other', 'read', 'write']);

    const client = sdkLikeClient({ getServerCapabilities: () => ({ logging: {} }) });
    const status = await probeOnce(client, { captureCatalog: 'summary' });
    expect(status.state).toBe('healthy');
    expect(client.listTools).not.toHaveBeenCalled();
    expect(status.catalog?.toolsListing).toEqual({ status: 'not_advertised' });
    expect(status.catalog?.resources).toEqual({ status: 'not_advertised' });
    expect(status.evidence?.listTools?.state).toBe('not_tested');
  });

  it('a failed tools/list still returns identity, as degraded', async () => {
    const client = sdkLikeClient({
      listTools: async () => {
        throw new Error('Method not found');
      },
    });
    const status = await probeOnce(client, { captureCatalog: 'summary', maxRetries: 1 });
    expect(status.state).toBe('degraded');
    expect(status.catalog?.toolsListing).toEqual({ status: 'failed', error: 'Method not found' });
    expect(status.catalog?.server.name).toBe('mock-server');
    expect(status.catalog?.catalogSha256).toBeNull();
  });

  it('stops paging at the page cap and says so', async () => {
    let calls = 0;
    const client = sdkLikeClient({
      listTools: async () => {
        calls += 1;
        return { tools: [{ name: `t${calls}` }], nextCursor: `c${calls}` };
      },
    });
    const status = await probeOnce(client, { captureCatalog: 'summary' });
    expect(calls).toBe(CATALOG_MAX_PAGES);
    expect(status.catalog?.toolsListing).toEqual({
      status: 'listed',
      count: CATALOG_MAX_PAGES,
      truncated: true,
    });
  });

  it('a failed probe drops the catalog of an earlier one', async () => {
    let fail = false;
    const client = sdkLikeClient({
      connect: async () => {
        if (fail) throw new Error('spawn echo ENOENT');
      },
    });
    const statuses: ServerStatus[] = [];
    const handlers: Array<() => void> = [];
    const monitor = new ServerMonitor(
      'cat',
      stdioConfig,
      { ...OPTIONS, captureCatalog: 'summary', maxRetries: 1 },
      (s) => statuses.push(s),
      () => {},
      {
        ...noTimers,
        setTimeout: ((fn: () => void) => {
          handlers.push(fn);
          return handlers.length;
        }) as unknown as typeof setTimeout,
      },
      () => ({ client, transport: {} }),
    );
    await monitor.start();
    expect(statuses.at(-1)?.catalog).toBeDefined();
    fail = true;
    handlers.at(-1)!();
    await vi.waitFor(() => expect(statuses.at(-1)?.lastError).toBeDefined());
    expect(statuses.at(-1)?.catalog).toBeUndefined();
  });
});

describe('ServerMonitor catalog capture over the real SDK (stdio fixture)', () => {
  async function capture(args: string[]): Promise<ServerStatus> {
    const statuses: ServerStatus[] = [];
    const monitor = new ServerMonitor(
      'catalog-fixture',
      { type: 'stdio', command: process.execPath, args: [catalogFixture, ...args] },
      { ...OPTIONS, captureCatalog: 'summary' },
      (s) => statuses.push(s),
      () => {},
    );
    try {
      await monitor.start();
      return statuses.filter((s) => s.state !== 'disconnected').at(-1)!;
    } finally {
      await monitor.stop();
    }
  }

  it('captures the paged catalog, identity and negotiated version', async () => {
    const status = await capture([]);
    expect(status.state).toBe('healthy');
    const cat = status.catalog!;
    expect(cat.server.name).toBe('catalog-fixture');
    expect(cat.server.version).toBe('1.2.0');
    expect(cat.server.protocolVersion).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(cat.toolsListing).toEqual({ status: 'listed', count: 6, truncated: false });
    expect(cat.annotations).toMatchObject({
      readOnly: 2,
      destructive: 3,
      destructiveByDefault: 1,
      unspecified: 1,
    });
    expect(cat.resources).toEqual({ status: 'listed', count: 2, truncated: false });
    expect(cat.prompts).toEqual({ status: 'listed', count: 1, truncated: false });
  }, 20_000);

  it('the read-only flag gives a smaller catalog with a different hash', async () => {
    const full = (await capture([])).catalog!;
    const ro = (await capture(['--read-only'])).catalog!;
    expect(ro.toolsListing).toMatchObject({ count: 3 });
    expect(ro.annotations.readOnly).toBe(3);
    expect(ro.catalogSha256).not.toBe(full.catalogSha256);
  }, 20_000);
});
