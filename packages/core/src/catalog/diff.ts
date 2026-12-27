import { diffTools, type SchemaChange } from '../../../probe-core/src/schema/diffTools';
import {
  ANNOTATION_HINTS,
  type AnnotationHint,
  type AnnotationSummary,
  type CatalogSnapshot,
  type CatalogTool,
  type CatalogTransport,
  type ListingOutcome,
  type ToolEffect,
} from './schema';

export interface Difference<T> {
  readonly left: T;
  readonly right: T;
}

export interface CatalogSide {
  readonly label: string;
  readonly transport: CatalogTransport;
  readonly serverName: string | null;
  readonly serverVersion: string | null;
  readonly protocolVersion: string | null;
  /** Null when tools were not listed. */
  readonly tools: number | null;
  readonly catalogSha256: string | null;
  readonly annotations: AnnotationSummary;
  readonly resources: number | null;
  readonly prompts: number | null;
}

export interface ToolChange {
  readonly name: string;
  readonly title?: Difference<string | null>;
  readonly descriptionChanged?: true;
  readonly inputSchemaChanged?: true;
  readonly outputSchemaChanged?: true;
  /** Schema-level changes, left to right; present only when both snapshots kept schemas. */
  readonly schemaChanges?: readonly SchemaChange[];
  readonly annotations?: readonly {
    readonly hint: AnnotationHint;
    readonly left: boolean | null;
    readonly right: boolean | null;
  }[];
  readonly effect?: Difference<ToolEffect>;
}

export interface CatalogDiff {
  /** Both sides listed tools, so the tool sets can be compared. */
  readonly comparable: boolean;
  /** Same catalog hash: every tool declares the same thing on both sides. */
  readonly identical: boolean;
  readonly left: CatalogSide;
  readonly right: CatalogSide;
  readonly server: {
    readonly transport?: Difference<CatalogTransport>;
    readonly name?: Difference<string | null>;
    readonly version?: Difference<string | null>;
    readonly protocolVersion?: Difference<string | null>;
  };
  readonly onlyInLeft: readonly string[];
  readonly onlyInRight: readonly string[];
  /** Tools present on both sides that declare something different, sorted by name. */
  readonly changed: readonly ToolChange[];
  /** Tools on both sides whose declared effect differs (e.g. read-only on one side only). */
  readonly effectChanges: number;
  /** Breaking schema changes left to right; null unless both snapshots kept schemas. */
  readonly breakingSchemaChanges: number | null;
}

function count(listing: ListingOutcome): number | null {
  return listing.status === 'listed' ? listing.count : null;
}

function side(snapshot: CatalogSnapshot, label: string): CatalogSide {
  return {
    label,
    transport: snapshot.transport,
    serverName: snapshot.server.name ?? null,
    serverVersion: snapshot.server.version ?? null,
    protocolVersion: snapshot.server.protocolVersion ?? null,
    tools: count(snapshot.toolsListing),
    catalogSha256: snapshot.catalogSha256,
    annotations: snapshot.annotations,
    resources: count(snapshot.resources),
    prompts: count(snapshot.prompts),
  };
}

function differ<T>(left: T, right: T): Difference<T> | undefined {
  return left === right ? undefined : { left, right };
}

function toolChange(
  l: CatalogTool,
  r: CatalogTool,
  left: CatalogSnapshot,
  right: CatalogSnapshot,
): ToolChange | null {
  const title = differ(l.title ?? null, r.title ?? null);
  const descriptionChanged = (l.description?.sha256 ?? null) !== (r.description?.sha256 ?? null);
  const inputSchemaChanged = l.inputSchemaSha256 !== r.inputSchemaSha256;
  const outputSchemaChanged = (l.outputSchemaSha256 ?? null) !== (r.outputSchemaSha256 ?? null);
  const annotations = ANNOTATION_HINTS.filter((h) => l.annotations[h] !== r.annotations[h]).map(
    (hint) => ({ hint, left: l.annotations[hint] ?? null, right: r.annotations[hint] ?? null }),
  );
  const effect = differ(l.effect, r.effect);

  let schemaChanges: SchemaChange[] | undefined;
  const ls = left.schemas?.[l.name];
  const rs = right.schemas?.[r.name];
  if ((inputSchemaChanged || outputSchemaChanged) && ls && rs) {
    schemaChanges = diffTools([{ name: l.name, ...ls }], [{ name: r.name, ...rs }]).changes;
  }

  if (
    !title &&
    !descriptionChanged &&
    !inputSchemaChanged &&
    !outputSchemaChanged &&
    annotations.length === 0
  ) {
    return null;
  }
  return {
    name: l.name,
    ...(title ? { title } : {}),
    ...(descriptionChanged ? { descriptionChanged: true as const } : {}),
    ...(inputSchemaChanged ? { inputSchemaChanged: true as const } : {}),
    ...(outputSchemaChanged ? { outputSchemaChanged: true as const } : {}),
    ...(schemaChanges ? { schemaChanges } : {}),
    ...(annotations.length ? { annotations } : {}),
    ...(effect ? { effect } : {}),
  };
}

/**
 * Compares two catalog snapshots, for example one server in two modes or over
 * two transports. Left and right are peers, not before and after. Pure.
 */
export function diffCatalogs(
  left: CatalogSnapshot,
  right: CatalogSnapshot,
  labels: { left: string; right: string } = { left: 'left', right: 'right' },
): CatalogDiff {
  const comparable =
    left.toolsListing.status === 'listed' && right.toolsListing.status === 'listed';
  const lTools = new Map(left.tools.map((t) => [t.name, t]));
  const rTools = new Map(right.tools.map((t) => [t.name, t]));
  const changed: ToolChange[] = [];
  for (const [name, l] of [...lTools].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const r = rTools.get(name);
    if (!r) continue;
    const change = toolChange(l, r, left, right);
    if (change) changed.push(change);
  }
  const bothKeptSchemas = left.schemas !== undefined && right.schemas !== undefined;
  const transport = differ(left.transport, right.transport);
  const name = differ(left.server.name ?? null, right.server.name ?? null);
  const version = differ(left.server.version ?? null, right.server.version ?? null);
  const protocolVersion = differ(
    left.server.protocolVersion ?? null,
    right.server.protocolVersion ?? null,
  );
  return {
    comparable,
    identical: comparable && left.catalogSha256 === right.catalogSha256,
    left: side(left, labels.left),
    right: side(right, labels.right),
    server: {
      ...(transport ? { transport } : {}),
      ...(name ? { name } : {}),
      ...(version ? { version } : {}),
      ...(protocolVersion ? { protocolVersion } : {}),
    },
    onlyInLeft: [...lTools.keys()].filter((n) => !rTools.has(n)).sort(),
    onlyInRight: [...rTools.keys()].filter((n) => !lTools.has(n)).sort(),
    changed,
    effectChanges: changed.filter((c) => c.effect).length,
    breakingSchemaChanges: bothKeptSchemas
      ? changed.reduce(
          (n, c) => n + (c.schemaChanges ?? []).filter((s) => s.severity === 'breaking').length,
          0,
        )
      : null,
  };
}
