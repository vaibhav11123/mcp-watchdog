import type { JsonRpcId, ProbePoint, ProbeTag } from './format';

/** The active probe's tool on `@modelcontextprotocol/server-filesystem`. */
export const PROBE_TOOL = 'list_allowed_directories';

/** `tools/call` `params._meta` key that tags a probe call. */
export const PROBE_META_KEY = 'mcp-watchdog/probe';

/** String JSON-RPC id prefix for probe calls sent by raw-frame harnesses: `<prefix><seq>:<point>`. */
export const PROBE_ID_PREFIX = 'mcp-watchdog-probe:';

export const PROBE_POINTS: readonly ProbePoint[] = [
  'start',
  'before_boundary_event',
  'after_boundary_event',
  'end',
];

function isProbePoint(value: unknown): value is ProbePoint {
  return typeof value === 'string' && (PROBE_POINTS as readonly string[]).includes(value);
}

/**
 * Read the probe tag of a `tools/call` request, from `params._meta` first and
 * then from the id prefix. Returns null for untagged calls.
 */
export function readProbeTag(id: JsonRpcId | null | undefined, params: unknown): ProbeTag | null {
  if (params && typeof params === 'object') {
    const meta = (params as { _meta?: unknown })._meta;
    if (meta && typeof meta === 'object') {
      const tag = (meta as Record<string, unknown>)[PROBE_META_KEY];
      if (tag && typeof tag === 'object') {
        const { point, seq, boundary_event } = tag as Record<string, unknown>;
        if (isProbePoint(point) && typeof seq === 'number' && Number.isInteger(seq)) {
          const out: ProbeTag = { point, seq };
          if (typeof boundary_event === 'string') out.boundary_event = boundary_event;
          return out;
        }
      }
    }
  }
  if (typeof id === 'string' && id.startsWith(PROBE_ID_PREFIX)) {
    const rest = id.slice(PROBE_ID_PREFIX.length);
    const sep = rest.indexOf(':');
    if (sep > 0) {
      const seq = Number(rest.slice(0, sep));
      const point = rest.slice(sep + 1);
      if (Number.isInteger(seq) && isProbePoint(point)) return { point, seq };
    }
  }
  return null;
}

/**
 * Parse the text result of `list_allowed_directories`
 * (`"Allowed directories:\n/a\n/b"`). Returns null when the result does not
 * have that shape, and an empty list when access is revoked.
 */
export function parseAllowedDirectories(result: unknown): string[] | null {
  if (!result || typeof result !== 'object') return null;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return null;
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const { type, text } = item as { type?: unknown; text?: unknown };
    if (type !== 'text' || typeof text !== 'string') continue;
    const normalized = text.replace(/\r\n/g, '\n');
    const header = 'Allowed directories:';
    if (!normalized.startsWith(header)) continue;
    return normalized
      .slice(header.length)
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }
  return null;
}
