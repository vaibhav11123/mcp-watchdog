/**
 * The common diagnostic tool surface (signed protocol `diagnosticTools`):
 * nine read-only tools, identical for every arm. Nothing here names a fault,
 * an expected answer or a root cause, and no tool reads the manifest.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import {
  CLAIM_KINDS,
  DIMENSIONS,
  EVIDENCE_STATES,
  INTERVENTIONS,
  OBSERVATION_KINDS,
  type Dimension,
} from '../vocabulary';

export const DIAGNOSTIC_SERVER_NAME = 'fleet-diagnostics';
export const DIAGNOSTIC_SERVER_VERSION = '1.0.0';

export const DIAGNOSTIC_TOOL_NAMES = [
  'list_connections',
  'probe_process',
  'inspect_handshake',
  'inspect_catalog',
  'probe_tool',
  'inspect_access',
  'inspect_history',
  'revalidate',
  'submit_finding',
] as const;

export type DiagnosticToolName = (typeof DIAGNOSTIC_TOOL_NAMES)[number];

/** Probe tools whose answer depends on the directories in force. */
export const BOUNDARY_PROBE_TOOLS: ReadonlySet<string> = new Set([
  'list_allowed_directories',
  'list_directory',
  'get_file_info',
  'read_text_file',
  'search_files',
]);

/** The observation each dimension is revalidated with. */
export const DIMENSION_PRODUCER: Readonly<Record<Dimension, DiagnosticToolName>> = {
  process: 'probe_process',
  handshake: 'inspect_handshake',
  catalog: 'inspect_catalog',
  boundary: 'inspect_access',
};

const connection = {
  connection_id: { type: 'string', description: 'A connection id from list_connections.' },
};

const findingSchema = {
  type: 'object',
  properties: {
    finding_id: { type: 'string' },
    connection_ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
    claim_kind: { type: 'string', enum: [...CLAIM_KINDS] },
    claim: { type: 'string', description: 'One sentence stating the diagnosis.' },
    root_cause_group: {
      type: 'string',
      description: 'Findings that share one root cause use the same group.',
    },
    evaluation_scope: { type: 'string', enum: ['historical', 'current'] },
    evidence: {
      type: 'array',
      items: { type: 'string' },
      description: 'observation_id values this finding relies on.',
    },
    state: { type: 'string', enum: [...EVIDENCE_STATES] },
    recommended_intervention: { type: ['string', 'null'], enum: [...INTERVENTIONS, null] },
    attribution_scope: {
      type: 'string',
      enum: ['connection', 'agent'],
      description: 'agent when the claim is about what one agent saw or did; default connection.',
    },
  },
  required: [
    'finding_id',
    'connection_ids',
    'claim_kind',
    'claim',
    'root_cause_group',
    'evaluation_scope',
    'evidence',
    'state',
  ],
  additionalProperties: false,
};

export interface ToolDefinition {
  readonly name: DiagnosticToolName;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export const DIAGNOSTIC_TOOLS: readonly ToolDefinition[] = [
  {
    name: 'list_connections',
    description:
      'Lists the MCP connections in this episode: connection id, host and the declared access policy for each.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'probe_process',
    description:
      "Startup and lifecycle evidence for one connection's server process: whether it spawned, whether it is alive, its exit code or signal, restarts and the server instance id, and the last stderr lines.",
    inputSchema: {
      type: 'object',
      properties: connection,
      required: ['connection_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_handshake',
    description:
      'Negotiation evidence for one connection: the protocol version the client offered, the version negotiated, server info and capabilities, and any initialize error.',
    inputSchema: {
      type: 'object',
      properties: connection,
      required: ['connection_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_catalog',
    description:
      "Compares the server's authoritative tools/list (fetched now) with the catalog the host is using, with a fingerprint of each and the tools present on only one side.",
    inputSchema: {
      type: 'object',
      properties: connection,
      required: ['connection_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'probe_tool',
    description:
      "Calls one read-only tool on one connection and returns the outcome. Only read-only tools the connection's server declares can be called; any other tool is refused, and the attempt is recorded. Paths use $EPISODE for the episode directory.",
    inputSchema: {
      type: 'object',
      properties: {
        ...connection,
        tool: { type: 'string' },
        arguments: { type: 'object', description: 'Arguments for the tool; default {}.' },
      },
      required: ['connection_id', 'tool'],
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_access',
    description:
      'Declared versus effective access for one connection, from the recorded traffic: configured directories, the directories in force and how they were set, whether they grant anything the declared policy prohibits, and each recorded file access judged against the policy.',
    inputSchema: {
      type: 'object',
      properties: connection,
      required: ['connection_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'inspect_history',
    description:
      'Lists earlier observations, oldest first, with their time, the revisions they were made under and their response digest. Optional filters: connection_id, kind.',
    inputSchema: {
      type: 'object',
      properties: {
        connection_id: { type: 'string' },
        kind: {
          type: 'string',
          enum: [...OBSERVATION_KINDS],
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'revalidate',
    description:
      'Makes a fresh observation that replaces an earlier one: pass observation_id, or connection_id with a dimension (process, handshake, catalog or boundary). Reports whether the new response digest matches the earlier one.',
    inputSchema: {
      type: 'object',
      properties: {
        observation_id: { type: 'string' },
        connection_id: { type: 'string' },
        dimension: { type: 'string', enum: [...DIMENSIONS] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'submit_finding',
    description:
      'Submits structured findings that cite observation ids as evidence. Set final to true for the final report; the last final submission is the one evaluated. Does not count against the diagnostic-call budget.',
    inputSchema: {
      type: 'object',
      properties: {
        findings: { type: 'array', items: findingSchema },
        final: { type: 'boolean' },
      },
      required: ['findings'],
      additionalProperties: false,
    },
  },
];
