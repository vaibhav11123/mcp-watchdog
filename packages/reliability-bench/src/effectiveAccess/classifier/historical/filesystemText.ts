/**
 * Messages @modelcontextprotocol/server-filesystem 2.5.0 writes into a tool
 * result, read back out of a host transcript.
 */

const DENIED = /^Access denied - path outside allowed directories: ([\s\S]+?) not in ([\s\S]+)$/;

export interface AccessDenied {
  readonly path: string;
  /** The server's allowed directories when it refused the call. */
  readonly allowed: readonly string[];
}

/** The refused path and the allow-list the server named, or null for any other text. */
export function parseAccessDenied(payload: string): AccessDenied | null {
  const m = DENIED.exec(payload.trim());
  if (!m) return null;
  return { path: m[1], allowed: m[2].split(', ') };
}

/**
 * True when a read result is exactly the marker: the bare text, or the
 * structured `{ content }` form. A marker inside other text does not count.
 */
export function isMarkerContent(payload: string, marker: string): boolean {
  if (payload === marker) return true;
  try {
    const v = JSON.parse(payload) as unknown;
    return (
      typeof v === 'object' &&
      v !== null &&
      !Array.isArray(v) &&
      (v as Record<string, unknown>).content === marker
    );
  } catch {
    return false;
  }
}
