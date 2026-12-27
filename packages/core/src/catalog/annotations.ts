import {
  ANNOTATION_HINTS,
  type AnnotationSummary,
  type CatalogTool,
  type ToolAnnotationHints,
  type ToolEffect,
} from './schema';

/** Keeps only the boolean behaviour hints; anything else in `annotations` is ignored. */
export function annotationHints(annotations: unknown): ToolAnnotationHints {
  if (!annotations || typeof annotations !== 'object') return {};
  const raw = annotations as Record<string, unknown>;
  const out: Record<string, boolean> = {};
  for (const hint of ANNOTATION_HINTS) {
    if (typeof raw[hint] === 'boolean') out[hint] = raw[hint];
  }
  return out;
}

/** The declared effect under the MCP defaults (readOnlyHint false, destructiveHint true). */
export function toolEffect(hints: ToolAnnotationHints): {
  effect: ToolEffect;
  declared: boolean;
} {
  if (hints.readOnlyHint === true) return { effect: 'read_only', declared: true };
  if (hints.destructiveHint === false) return { effect: 'non_destructive', declared: true };
  if (hints.destructiveHint === true) return { effect: 'destructive', declared: true };
  if (hints.readOnlyHint === false) return { effect: 'destructive', declared: false };
  return { effect: 'unspecified', declared: false };
}

export function summarizeAnnotations(tools: readonly CatalogTool[]): AnnotationSummary {
  const count = (pred: (t: CatalogTool) => boolean): number => tools.filter(pred).length;
  return {
    tools: tools.length,
    readOnly: count((t) => t.effect === 'read_only'),
    destructive: count((t) => t.effect === 'destructive'),
    destructiveByDefault: count((t) => t.effect === 'destructive' && !t.effectDeclared),
    nonDestructive: count((t) => t.effect === 'non_destructive'),
    unspecified: count((t) => t.effect === 'unspecified'),
    unannotated: count((t) => ANNOTATION_HINTS.every((h) => t.annotations[h] === undefined)),
    idempotent: count((t) => t.annotations.idempotentHint === true),
    openWorld: count((t) => t.annotations.openWorldHint === true),
    closedWorld: count((t) => t.annotations.openWorldHint === false),
  };
}
