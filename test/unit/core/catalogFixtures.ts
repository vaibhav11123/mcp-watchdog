import type { RawCatalogObservation } from '../../../packages/core/src/catalog';

/**
 * A dashboards server observed in two modes, shaped like the lab's Grafana
 * qualification: the read-only flag drops the write tools, and one tool name
 * declares a different effect between modes.
 */
const SEARCH = {
  name: 'search_dashboards',
  title: 'Search dashboards',
  description: 'Find dashboards by title or tag.',
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string' }, tag: { type: 'string' } },
    required: ['query'],
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

const GET = {
  name: 'get_dashboard',
  description: 'Get one dashboard by uid.',
  inputSchema: { type: 'object', properties: { uid: { type: 'string' } }, required: ['uid'] },
  annotations: { readOnlyHint: true, idempotentHint: true },
};

const ANNOTATE_READONLY = {
  name: 'list_annotations',
  description: 'List annotations.',
  inputSchema: { type: 'object', properties: { dashboard: { type: 'string' } } },
  annotations: { readOnlyHint: true },
};

const ANNOTATE_DEFAULT = {
  name: 'list_annotations',
  description: 'List or create annotations.',
  inputSchema: {
    type: 'object',
    properties: { dashboard: { type: 'string' }, text: { type: 'string' } },
    required: ['dashboard'],
  },
  annotations: { readOnlyHint: false },
};

const UPDATE = {
  name: 'update_dashboard',
  description: 'Create or replace a dashboard.',
  inputSchema: {
    type: 'object',
    properties: { uid: { type: 'string' }, json: { type: 'object' } },
    required: ['json', 'uid'],
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
};

const DELETE = {
  name: 'delete_dashboard',
  description: 'Delete a dashboard.',
  inputSchema: { type: 'object', properties: { uid: { type: 'string' } }, required: ['uid'] },
  annotations: { destructiveHint: true, openWorldHint: false },
};

const ADD_PANEL = {
  name: 'add_panel',
  description: 'Append a panel.',
  inputSchema: { type: 'object', properties: { uid: { type: 'string' } } },
  annotations: { readOnlyHint: false, destructiveHint: false },
};

const UNANNOTATED = {
  name: 'render_panel',
  description: 'Render a panel to PNG.',
  inputSchema: { type: 'object', properties: { uid: { type: 'string' } } },
};

const SERVER_INFO = { name: 'dashboards-mcp', version: '2.10.0' };
const CAPABILITIES = { tools: { listChanged: true }, resources: {}, logging: {} };

export function readOnlyMode(
  overrides: Partial<RawCatalogObservation> = {},
): RawCatalogObservation {
  return {
    transport: 'stdio',
    observedAtMs: Date.UTC(2026, 11, 27, 12, 0, 0),
    serverInfo: SERVER_INFO,
    protocolVersion: '2025-11-25',
    capabilities: CAPABILITIES,
    tools: { status: 'listed', items: [SEARCH, GET, ANNOTATE_READONLY], truncated: false },
    resources: { status: 'listed', count: 2, truncated: false },
    prompts: { status: 'not_advertised' },
    ...overrides,
  };
}

export function defaultMode(overrides: Partial<RawCatalogObservation> = {}): RawCatalogObservation {
  return readOnlyMode({
    tools: {
      status: 'listed',
      items: [UPDATE, SEARCH, DELETE, GET, ANNOTATE_DEFAULT, ADD_PANEL, UNANNOTATED],
      truncated: false,
    },
    ...overrides,
  });
}

export const TOOLS = {
  SEARCH,
  GET,
  ANNOTATE_READONLY,
  ANNOTATE_DEFAULT,
  UPDATE,
  DELETE,
  ADD_PANEL,
};
