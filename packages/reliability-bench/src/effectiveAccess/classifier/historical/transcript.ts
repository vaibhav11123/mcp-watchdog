/**
 * The neutral shape every host transcript parser produces: one tool exchange
 * per call the transcript shows, with the tool's own payload as the host
 * recorded it, host wrapping removed.
 */

export type ResultFlag = 'success' | 'error' | 'unflagged';

export interface ToolResult {
  /** `unflagged` when the host format does not mark errors. */
  readonly flag: ResultFlag;
  readonly payload: string;
}

export interface ToolExchange {
  readonly call_id: string | null;
  /** Unqualified MCP tool name (no server prefix); null when the request was not captured. */
  readonly tool: string | null;
  readonly arguments: Readonly<Record<string, unknown>> | null;
  /** Null when no complete result was captured. */
  readonly result: ToolResult | null;
}

export type TranscriptParser = (text: string) => ToolExchange[];

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Every complete JSON object in `text` that starts with `prefix`. A cut or
 * torn object is skipped, never repaired.
 */
export function scanJsonObjects(text: string, prefix: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf(prefix, from);
    if (start < 0) return out;
    from = start + 1;
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (ch === '\\') i++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        end = i;
        break;
      }
    }
    if (end < 0) continue;
    try {
      const value = JSON.parse(text.slice(start, end + 1)) as unknown;
      if (isRecord(value)) out.push(value);
    } catch {
      // torn or cut object: not evidence
    }
  }
}

/** Merge exchanges of one call seen in several snippets; a field one snippet lacks is filled from another. */
export function mergeExchanges(lists: readonly (readonly ToolExchange[])[]): ToolExchange[] {
  const out: ToolExchange[] = [];
  const byId = new Map<string, number>();
  for (const list of lists) {
    for (const x of list) {
      const at = x.call_id === null ? undefined : byId.get(x.call_id);
      if (at === undefined) {
        if (x.call_id !== null) byId.set(x.call_id, out.length);
        out.push(x);
        continue;
      }
      const prev = out[at];
      out[at] = {
        call_id: prev.call_id,
        tool: prev.tool ?? x.tool,
        arguments: prev.arguments ?? x.arguments,
        result: prev.result ?? x.result,
      };
    }
  }
  return out;
}
