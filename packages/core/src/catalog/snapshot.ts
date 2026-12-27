import { canonicalJson, sha256Hex } from '../access/evidence/digest';
import { annotationHints, summarizeAnnotations, toolEffect } from './annotations';
import {
  CATALOG_SCHEMA,
  type BuildCatalogOptions,
  type CatalogServerIdentity,
  type CatalogSnapshot,
  type CatalogTool,
  type CatalogToolSchemas,
  type ListingOutcome,
  type RawCatalogObservation,
} from './schema';

const MAX_TEXT = 200;

function shortText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const t = value.trim();
  if (!t) return undefined;
  return t.length <= MAX_TEXT ? t : `${t.slice(0, MAX_TEXT - 1)}…`;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** `required` lists are sets: sort them at every depth so their order does not change a hash. */
export function normalizeSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeSchema);
  const obj = asObject(value);
  if (!obj) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    out[k] =
      k === 'required' && Array.isArray(v) && v.every((x) => typeof x === 'string')
        ? [...v].sort()
        : normalizeSchema(v);
  }
  return out;
}

export function schemaSha256(schema: unknown): string {
  return sha256Hex(canonicalJson(normalizeSchema(asObject(schema) ?? {})));
}

function serverIdentity(raw: RawCatalogObservation): CatalogServerIdentity {
  const info = asObject(raw.serverInfo) ?? {};
  const caps = asObject(raw.capabilities) ?? {};
  const name = shortText(info.name);
  const version = shortText(info.version);
  const title = shortText(info.title);
  const protocolVersion = shortText(raw.protocolVersion);
  return {
    ...(name ? { name } : {}),
    ...(version ? { version } : {}),
    ...(title ? { title } : {}),
    ...(protocolVersion ? { protocolVersion } : {}),
    capabilities: Object.keys(caps)
      .filter((k) => caps[k] !== undefined)
      .sort(),
  };
}

function observeTool(item: Record<string, unknown>, name: string): CatalogTool {
  const annotations = annotationHints(item.annotations);
  const { effect, declared } = toolEffect(annotations);
  const title = shortText(item.title) ?? shortText(asObject(item.annotations)?.title);
  const description = typeof item.description === 'string' ? item.description : undefined;
  return {
    name,
    ...(title ? { title } : {}),
    description: description
      ? { length: description.length, sha256: sha256Hex(description) }
      : null,
    inputSchemaSha256: schemaSha256(item.inputSchema),
    ...(asObject(item.outputSchema) ? { outputSchemaSha256: schemaSha256(item.outputSchema) } : {}),
    annotations,
    effect,
    effectDeclared: declared,
  };
}

/** Hash over everything a tool declares, order-independent across tools. */
export function catalogSha256(tools: readonly CatalogTool[]): string {
  return sha256Hex(
    canonicalJson(
      tools.map((t) => ({
        name: t.name,
        title: t.title,
        description: t.description?.sha256,
        input: t.inputSchemaSha256,
        output: t.outputSchemaSha256,
        annotations: t.annotations,
      })),
    ),
  );
}

/**
 * Normalizes one probe's observation into a `watchdog-catalog/v1` snapshot.
 * Pure: the same observation gives the same snapshot.
 */
export function buildCatalogSnapshot(
  raw: RawCatalogObservation,
  options: BuildCatalogOptions = {},
): CatalogSnapshot {
  const byName = new Map<string, { tool: CatalogTool; item: Record<string, unknown> }>();
  const duplicates = new Set<string>();
  let malformed = 0;
  let toolsListing: ListingOutcome;

  if (raw.tools.status === 'listed') {
    for (const entry of raw.tools.items) {
      const item = asObject(entry);
      const name = item && typeof item.name === 'string' ? item.name : '';
      if (!item || !name) {
        malformed += 1;
        continue;
      }
      if (byName.has(name)) {
        duplicates.add(name);
        continue;
      }
      byName.set(name, { tool: observeTool(item, name), item });
    }
    toolsListing = { status: 'listed', count: byName.size, truncated: raw.tools.truncated };
  } else {
    toolsListing = raw.tools;
  }

  const names = [...byName.keys()].sort();
  const tools = names.map((n) => byName.get(n)!.tool);

  let schemas: Record<string, CatalogToolSchemas> | undefined;
  if (options.includeSchemas && raw.tools.status === 'listed') {
    schemas = {};
    for (const n of names) {
      const { item } = byName.get(n)!;
      const output = asObject(item.outputSchema);
      schemas[n] = {
        inputSchema: normalizeSchema(asObject(item.inputSchema) ?? {}) as Record<string, unknown>,
        ...(output ? { outputSchema: normalizeSchema(output) as Record<string, unknown> } : {}),
      };
    }
  }

  return {
    schema: CATALOG_SCHEMA,
    source: 'watchdog_probe',
    transport: raw.transport,
    observedAt: new Date(raw.observedAtMs).toISOString(),
    server: serverIdentity(raw),
    toolsListing,
    tools,
    catalogSha256: raw.tools.status === 'listed' ? catalogSha256(tools) : null,
    annotations: summarizeAnnotations(tools),
    resources: raw.resources,
    prompts: raw.prompts,
    anomalies: { malformedTools: malformed, duplicateToolNames: [...duplicates].sort() },
    ...(schemas ? { schemas } : {}),
  };
}
