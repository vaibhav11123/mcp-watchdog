/**
 * Evidence compression (screening factor B): the view of an observation the
 * model reads. The full `fleet-evidence/v1` record stays with the engine;
 * the model gets the id it must cite, the connection, kind, request time,
 * instance, the four observed revisions, a digest prefix and the facts.
 *
 * The safe view is self-verifying: the digest of its facts equals the
 * record's `response_digest`, so a reader can check the view against the
 * record and a finding's trace still binds. The lossy view (negative control)
 * truncates lists and drops revisions and the digest.
 *
 * Pure: no I/O, no `vscode`, no runtime dependency.
 */

import { responseDigest, type FleetObservation } from '../evidence';
import { DIMENSION_REVISION_KEY, DIMENSIONS } from '../vocabulary';

export const DIGEST_PREFIX_CHARS = 16;

export interface CompactEvidence {
  readonly id: string;
  readonly c: string;
  readonly k: string;
  readonly t: number;
  readonly i: string | null;
  /** process, handshake, catalog, boundary revisions as observed. */
  readonly r: readonly (number | null)[];
  readonly dg: string;
  readonly f: Readonly<Record<string, unknown>>;
}

function revisions(o: FleetObservation): (number | null)[] {
  return DIMENSIONS.map((d) => {
    const f = o.dimension_revisions[DIMENSION_REVISION_KEY[d]];
    return f.status === 'known' ? (f.value as number) : null;
  });
}

function truncate(v: unknown): unknown {
  if (Array.isArray(v)) return v.slice(0, 2).map(truncate);
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, truncate(x)]));
  }
  return v;
}

export function compactObservation(
  o: FleetObservation,
  variant: 'safe' | 'lossy',
): CompactEvidence {
  const instance =
    o.server_instance_id.status === 'known' ? (o.server_instance_id.value as string) : null;
  if (variant === 'lossy') {
    return {
      id: o.observation_id,
      c: o.connection_id,
      k: o.kind,
      t: o.monotonic_time.request_ms,
      i: instance,
      r: [],
      dg: '',
      f: truncate(o.detail) as Record<string, unknown>,
    };
  }
  return {
    id: o.observation_id,
    c: o.connection_id,
    k: o.kind,
    t: o.monotonic_time.request_ms,
    i: instance,
    r: revisions(o),
    dg: o.response_digest.slice(0, DIGEST_PREFIX_CHARS),
    f: o.detail,
  };
}

/** Problems that make a view unusable as evidence for a finding's trace. */
export function compactIntegrity(o: FleetObservation, v: CompactEvidence): string[] {
  const problems: string[] = [];
  if (v.id !== o.observation_id) problems.push('observation id changed');
  if (v.dg.length < DIGEST_PREFIX_CHARS) problems.push('digest missing');
  const digest = responseDigest(v.f);
  if (digest !== o.response_digest) problems.push('facts do not match the response digest');
  else if (!digest.startsWith(v.dg)) problems.push('digest prefix does not match');
  const want = revisions(o);
  if (v.r.length !== want.length || v.r.some((x, i) => x !== want[i])) {
    problems.push('revisions missing or changed');
  }
  return problems;
}

export interface TokenRates {
  /** Bytes per token for JSON text other than hex runs. */
  readonly bytes_per_token: number;
  /** Characters per token inside hex runs (digests, ids). */
  readonly hex_chars_per_token: number;
}

const HEX_RUN = /[0-9a-f]{16,}/g;

/** Token estimate for evidence text: hex runs tokenize far worse than prose. */
export function estimateTokens(text: string, rates: TokenRates): number {
  let hex = 0;
  for (const m of text.matchAll(HEX_RUN)) hex += m[0].length;
  const other = Buffer.byteLength(text, 'utf8') - hex;
  return Math.ceil(other / rates.bytes_per_token + hex / rates.hex_chars_per_token);
}
