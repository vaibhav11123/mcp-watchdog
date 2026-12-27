import { createHash } from 'node:crypto';
import type { ContentDigest } from './schema';

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** JSON with object keys sorted at every depth, so equal values give equal text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Digest of each `content` item of a tool result: a text item hashes its text,
 * so it can be matched against the digest of a known file or marker without
 * substring search; any other item hashes its canonical JSON.
 */
export function contentDigests(result: unknown): ContentDigest[] {
  if (result === null || typeof result !== 'object') return [];
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  return content.map((item) => {
    const { type, text } = (item ?? {}) as { type?: unknown; text?: unknown };
    const kind = typeof type === 'string' ? type : 'unknown';
    return {
      type: kind,
      sha256:
        kind === 'text' && typeof text === 'string'
          ? sha256Hex(text)
          : sha256Hex(canonicalJson(item)),
    };
  });
}
