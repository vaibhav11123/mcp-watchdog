/**
 * `watchdog-catalog/v1`: what one Watchdog probe observed a server declare.
 *
 * A snapshot comes from Watchdog's own connection (`source: watchdog_probe`),
 * never from a host session. Tool descriptions and schemas are kept as
 * digests, so a snapshot stays small and holds no free text beyond tool
 * names and titles. Full schemas are kept only when the caller asks
 * (`includeSchemas`), for schema-level diffs.
 */

export const CATALOG_SCHEMA = 'watchdog-catalog/v1' as const;

export type CatalogTransport = 'stdio' | 'http' | 'sse';

/** The four boolean behaviour hints of MCP tool annotations. Absent means not declared. */
export interface ToolAnnotationHints {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export const ANNOTATION_HINTS = [
  'readOnlyHint',
  'destructiveHint',
  'idempotentHint',
  'openWorldHint',
] as const satisfies readonly (keyof ToolAnnotationHints)[];

export type AnnotationHint = (typeof ANNOTATION_HINTS)[number];

/**
 * The declared effect of a tool, read from its annotations with the MCP
 * defaults: `readOnlyHint` defaults to false and `destructiveHint` to true.
 * `unspecified`: the tool declares neither hint, so a client must treat it as
 * potentially destructive.
 */
export type ToolEffect = 'read_only' | 'destructive' | 'non_destructive' | 'unspecified';

export interface CatalogTool {
  readonly name: string;
  /** `title`, else `annotations.title`. */
  readonly title?: string;
  /** Length and SHA-256 of the description; null when the tool has none. */
  readonly description: { readonly length: number; readonly sha256: string } | null;
  /** SHA-256 of the canonical input schema (keys sorted, `required` sorted). */
  readonly inputSchemaSha256: string;
  readonly outputSchemaSha256?: string;
  readonly annotations: ToolAnnotationHints;
  readonly effect: ToolEffect;
  /** False when `effect` comes from an MCP default rather than an explicit hint. */
  readonly effectDeclared: boolean;
}

export interface AnnotationSummary {
  readonly tools: number;
  readonly readOnly: number;
  readonly destructive: number;
  /** Destructive only by the MCP default (`readOnlyHint: false`, no `destructiveHint`). */
  readonly destructiveByDefault: number;
  readonly nonDestructive: number;
  /** Neither `readOnlyHint` nor `destructiveHint` declared. */
  readonly unspecified: number;
  /** None of the four hints declared. */
  readonly unannotated: number;
  readonly idempotent: number;
  readonly openWorld: number;
  readonly closedWorld: number;
}

/** How a list request went. `not_advertised`: the server did not declare the capability. */
export type ListingOutcome =
  | { readonly status: 'listed'; readonly count: number; readonly truncated: boolean }
  | { readonly status: 'not_advertised' }
  | { readonly status: 'failed'; readonly error: string };

export interface CatalogServerIdentity {
  /** From `initialize` `serverInfo`. */
  readonly name?: string;
  readonly version?: string;
  readonly title?: string;
  /** The protocol version the server answered in `initialize`. */
  readonly protocolVersion?: string;
  /** Top-level capability names the server declared, sorted. */
  readonly capabilities: readonly string[];
}

export interface CatalogAnomalies {
  /** `tools/list` items without a string name; they are left out of `tools`. */
  readonly malformedTools: number;
  /** Names listed more than once; only the first is kept. */
  readonly duplicateToolNames: readonly string[];
}

export interface CatalogToolSchemas {
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema?: Record<string, unknown>;
}

export interface CatalogSnapshot {
  readonly schema: typeof CATALOG_SCHEMA;
  readonly source: 'watchdog_probe';
  readonly transport: CatalogTransport;
  readonly observedAt: string;
  readonly server: CatalogServerIdentity;
  readonly toolsListing: ListingOutcome;
  /** Sorted by name. */
  readonly tools: readonly CatalogTool[];
  /** SHA-256 over every tool's name, title, description, schemas and annotations; null when tools were not listed. */
  readonly catalogSha256: string | null;
  readonly annotations: AnnotationSummary;
  readonly resources: ListingOutcome;
  readonly prompts: ListingOutcome;
  readonly anomalies: CatalogAnomalies;
  /** Present only when the snapshot was built with `includeSchemas`. Keyed by tool name. */
  readonly schemas?: Readonly<Record<string, CatalogToolSchemas>>;
}

/** What a probe collected, before normalization. */
export interface RawCatalogObservation {
  readonly transport: CatalogTransport;
  readonly observedAtMs: number;
  readonly serverInfo?: unknown;
  readonly protocolVersion?: string;
  readonly capabilities?: unknown;
  readonly tools:
    | { readonly status: 'listed'; readonly items: readonly unknown[]; readonly truncated: boolean }
    | { readonly status: 'not_advertised' }
    | { readonly status: 'failed'; readonly error: string };
  readonly resources: ListingOutcome;
  readonly prompts: ListingOutcome;
}

export interface BuildCatalogOptions {
  /** Keep full input and output schemas, for schema-level diffs. Off by default. */
  readonly includeSchemas?: boolean;
}
