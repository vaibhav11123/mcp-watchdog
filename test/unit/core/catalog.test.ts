import { describe, expect, it } from 'vitest';
import {
  CATALOG_SCHEMA,
  annotationHints,
  buildCatalogSnapshot,
  diffCatalogs,
  schemaSha256,
  toolEffect,
} from '../../../packages/core/src/catalog';
import { TOOLS, defaultMode, readOnlyMode } from './catalogFixtures';

describe('buildCatalogSnapshot', () => {
  it('normalizes identity, listings and tools from one probe', () => {
    const snap = buildCatalogSnapshot(readOnlyMode());
    expect(snap.schema).toBe(CATALOG_SCHEMA);
    expect(snap.source).toBe('watchdog_probe');
    expect(snap.transport).toBe('stdio');
    expect(snap.observedAt).toBe('2026-12-27T12:00:00.000Z');
    expect(snap.server).toEqual({
      name: 'dashboards-mcp',
      version: '2.10.0',
      protocolVersion: '2025-11-25',
      capabilities: ['logging', 'resources', 'tools'],
    });
    expect(snap.toolsListing).toEqual({ status: 'listed', count: 3, truncated: false });
    expect(snap.tools.map((t) => t.name)).toEqual([
      'get_dashboard',
      'list_annotations',
      'search_dashboards',
    ]);
    expect(snap.resources).toEqual({ status: 'listed', count: 2, truncated: false });
    expect(snap.prompts).toEqual({ status: 'not_advertised' });
    expect(snap.catalogSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(snap.schemas).toBeUndefined();
  });

  it('keeps descriptions as length and digest only, never the text', () => {
    const snap = buildCatalogSnapshot(readOnlyMode());
    const search = snap.tools.find((t) => t.name === 'search_dashboards')!;
    expect(search.title).toBe('Search dashboards');
    expect(search.description).toEqual({
      length: TOOLS.SEARCH.description.length,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(JSON.stringify(snap)).not.toContain(TOOLS.SEARCH.description);
  });

  it('gives the same hash whatever the tool, key or required order', () => {
    const a = buildCatalogSnapshot(readOnlyMode());
    const shuffled = readOnlyMode({
      tools: {
        status: 'listed',
        truncated: false,
        items: [
          TOOLS.ANNOTATE_READONLY,
          {
            annotations: { openWorldHint: false, readOnlyHint: true },
            inputSchema: {
              required: ['query'],
              properties: { tag: { type: 'string' }, query: { type: 'string' } },
              type: 'object',
            },
            description: TOOLS.SEARCH.description,
            title: TOOLS.SEARCH.title,
            name: TOOLS.SEARCH.name,
          },
          TOOLS.GET,
        ],
      },
    });
    expect(buildCatalogSnapshot(shuffled).catalogSha256).toBe(a.catalogSha256);
    expect(schemaSha256({ type: 'object', required: ['b', 'a'] })).toBe(
      schemaSha256({ required: ['a', 'b'], type: 'object' }),
    );
  });

  it('changes the hash when any declared field changes', () => {
    const base = buildCatalogSnapshot(readOnlyMode()).catalogSha256;
    const flipped = readOnlyMode({
      tools: {
        status: 'listed',
        truncated: false,
        items: [TOOLS.SEARCH, TOOLS.GET, { ...TOOLS.ANNOTATE_READONLY, annotations: {} }],
      },
    });
    const described = readOnlyMode({
      tools: {
        status: 'listed',
        truncated: false,
        items: [TOOLS.SEARCH, { ...TOOLS.GET, description: 'Other.' }, TOOLS.ANNOTATE_READONLY],
      },
    });
    expect(buildCatalogSnapshot(flipped).catalogSha256).not.toBe(base);
    expect(buildCatalogSnapshot(described).catalogSha256).not.toBe(base);
  });

  it('summarizes annotations with the MCP defaults', () => {
    const snap = buildCatalogSnapshot(defaultMode());
    expect(snap.annotations).toEqual({
      tools: 7,
      readOnly: 2,
      destructive: 3,
      destructiveByDefault: 1,
      nonDestructive: 1,
      unspecified: 1,
      unannotated: 1,
      idempotent: 2,
      openWorld: 0,
      closedWorld: 2,
    });
    const byName = Object.fromEntries(snap.tools.map((t) => [t.name, t]));
    expect(byName.list_annotations).toMatchObject({ effect: 'destructive', effectDeclared: false });
    expect(byName.delete_dashboard).toMatchObject({ effect: 'destructive', effectDeclared: true });
    expect(byName.add_panel).toMatchObject({ effect: 'non_destructive', effectDeclared: true });
    expect(byName.render_panel).toMatchObject({ effect: 'unspecified', effectDeclared: false });
  });

  it('records malformed and duplicate tools instead of guessing', () => {
    const snap = buildCatalogSnapshot(
      readOnlyMode({
        tools: {
          status: 'listed',
          truncated: true,
          items: [TOOLS.GET, { ...TOOLS.GET, description: 'dup' }, { title: 'no name' }, 42, null],
        },
      }),
    );
    expect(snap.tools).toHaveLength(1);
    expect(snap.tools[0]!.description?.length).toBe(TOOLS.GET.description.length);
    expect(snap.toolsListing).toEqual({ status: 'listed', count: 1, truncated: true });
    expect(snap.anomalies).toEqual({ malformedTools: 3, duplicateToolNames: ['get_dashboard'] });
  });

  it('reports a failed or missing tools listing without a hash', () => {
    const failed = buildCatalogSnapshot(
      readOnlyMode({ tools: { status: 'failed', error: 'Method not found' } }),
    );
    expect(failed.toolsListing).toEqual({ status: 'failed', error: 'Method not found' });
    expect(failed.tools).toEqual([]);
    expect(failed.catalogSha256).toBeNull();
    const none = buildCatalogSnapshot(readOnlyMode({ tools: { status: 'not_advertised' } }));
    expect(none.toolsListing).toEqual({ status: 'not_advertised' });
    expect(none.catalogSha256).toBeNull();
  });

  it('keeps normalized schemas only when asked', () => {
    const snap = buildCatalogSnapshot(readOnlyMode(), { includeSchemas: true });
    expect(Object.keys(snap.schemas!)).toEqual([
      'get_dashboard',
      'list_annotations',
      'search_dashboards',
    ]);
    expect(snap.schemas!.search_dashboards!.inputSchema).toEqual(TOOLS.SEARCH.inputSchema);
  });

  it('ignores identity fields that are not strings and clips long ones', () => {
    const snap = buildCatalogSnapshot(
      readOnlyMode({
        serverInfo: { name: 'x'.repeat(500), version: 7 },
        protocolVersion: undefined,
        capabilities: 'nope',
      }),
    );
    expect(snap.server.name).toHaveLength(200);
    expect(snap.server.version).toBeUndefined();
    expect(snap.server.protocolVersion).toBeUndefined();
    expect(snap.server.capabilities).toEqual([]);
  });

  it('is deterministic', () => {
    expect(buildCatalogSnapshot(defaultMode())).toEqual(buildCatalogSnapshot(defaultMode()));
  });
});

describe('annotation helpers', () => {
  it('keeps only boolean hints', () => {
    expect(
      annotationHints({ readOnlyHint: 'yes', destructiveHint: false, title: 'T', other: true }),
    ).toEqual({ destructiveHint: false });
    expect(annotationHints(null)).toEqual({});
  });

  it('reads effect with readOnlyHint winning over destructiveHint', () => {
    expect(toolEffect({ readOnlyHint: true, destructiveHint: true })).toEqual({
      effect: 'read_only',
      declared: true,
    });
    expect(toolEffect({})).toEqual({ effect: 'unspecified', declared: false });
  });
});

describe('diffCatalogs', () => {
  it('explains how two modes of the same server differ', () => {
    const ro = buildCatalogSnapshot(readOnlyMode());
    const full = buildCatalogSnapshot(defaultMode());
    const diff = diffCatalogs(ro, full, { left: '--read-only', right: 'default' });
    expect(diff.comparable).toBe(true);
    expect(diff.identical).toBe(false);
    expect(diff.left).toMatchObject({
      label: '--read-only',
      tools: 3,
      resources: 2,
      prompts: null,
    });
    expect(diff.right).toMatchObject({ label: 'default', tools: 7 });
    expect(diff.onlyInLeft).toEqual([]);
    expect(diff.onlyInRight).toEqual([
      'add_panel',
      'delete_dashboard',
      'render_panel',
      'update_dashboard',
    ]);
    expect(diff.changed).toHaveLength(1);
    expect(diff.changed[0]).toEqual({
      name: 'list_annotations',
      descriptionChanged: true,
      inputSchemaChanged: true,
      annotations: [{ hint: 'readOnlyHint', left: true, right: false }],
      effect: { left: 'read_only', right: 'destructive' },
    });
    expect(diff.effectChanges).toBe(1);
    expect(diff.breakingSchemaChanges).toBeNull();
    expect(diff.server).toEqual({});
  });

  it('adds schema-level changes when both snapshots kept schemas', () => {
    const ro = buildCatalogSnapshot(readOnlyMode(), { includeSchemas: true });
    const full = buildCatalogSnapshot(defaultMode(), { includeSchemas: true });
    const diff = diffCatalogs(ro, full);
    const change = diff.changed.find((c) => c.name === 'list_annotations')!;
    expect(change.schemaChanges?.map((c) => [c.code, c.severity]).sort()).toEqual([
      ['schema.property.added', 'info'],
      ['schema.property.required.added', 'breaking'],
    ]);
    expect(diff.breakingSchemaChanges).toBe(1);
  });

  it('explains a transport difference with one extra tool', () => {
    const stdio = buildCatalogSnapshot(readOnlyMode());
    const http = buildCatalogSnapshot(
      readOnlyMode({
        transport: 'http',
        protocolVersion: '2025-06-18',
        tools: {
          status: 'listed',
          truncated: false,
          items: [
            TOOLS.SEARCH,
            TOOLS.GET,
            TOOLS.ANNOTATE_READONLY,
            { name: 'health', inputSchema: {} },
          ],
        },
      }),
    );
    const diff = diffCatalogs(stdio, http, { left: 'stdio', right: 'http' });
    expect(diff.server).toEqual({
      transport: { left: 'stdio', right: 'http' },
      protocolVersion: { left: '2025-11-25', right: '2025-06-18' },
    });
    expect(diff.onlyInRight).toEqual(['health']);
    expect(diff.changed).toEqual([]);
  });

  it('marks identical catalogs and refuses to compare unlisted tools', () => {
    const a = buildCatalogSnapshot(readOnlyMode());
    expect(diffCatalogs(a, buildCatalogSnapshot(readOnlyMode())).identical).toBe(true);
    const failed = buildCatalogSnapshot(readOnlyMode({ tools: { status: 'failed', error: 'x' } }));
    const diff = diffCatalogs(a, failed);
    expect(diff.comparable).toBe(false);
    expect(diff.identical).toBe(false);
    expect(diff.right.tools).toBeNull();
  });
});
