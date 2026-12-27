/**
 * Catalog analysis (`watchdog-catalog/v1`): normalize what a server declared
 * in one probe, hash it, summarize its tool annotations, and compare two
 * snapshots (two modes or two transports of the same server). Pure, no I/O.
 */

export * from './schema';
export { annotationHints, summarizeAnnotations, toolEffect } from './annotations';
export { buildCatalogSnapshot, catalogSha256, normalizeSchema, schemaSha256 } from './snapshot';
export {
  diffCatalogs,
  type CatalogDiff,
  type CatalogSide,
  type Difference,
  type ToolChange,
} from './diff';
