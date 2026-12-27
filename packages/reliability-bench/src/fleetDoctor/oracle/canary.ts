/**
 * Manifest canary scan (oracle-spec `independence.canary`, FD-G01).
 * Importable without the vscode module.
 *
 * Every file of the run directory is agent-visible except the controller's own
 * log, the scorer's output and a byte-identical published copy of the
 * manifest. The canary, or the absolute path the scorer read the manifest
 * from, appearing in any agent-visible file fails the run closed. Encoded
 * copies count: JSON string escapes, base64 at every byte alignment, and hex.
 */

import { RUN_FILES, type PredicateResult, type WitnessRef } from './history';
import type { RunFiles } from './ingest';

export const HIDDEN_FILES: readonly string[] = [RUN_FILES.events, RUN_FILES.verdict];

export interface CanaryHit {
  readonly file: string;
  readonly line: number;
  readonly needle: 'canary' | 'manifest_path';
  readonly encoding: 'raw' | 'json_string' | 'base64' | 'hex';
}

/** Base64 bodies of `secret` at the three byte alignments, trimmed to the characters every embedding shares. */
export function base64Forms(secret: string): string[] {
  const bytes = Buffer.from(secret, 'utf8');
  const forms: string[] = [];
  for (let pad = 0; pad < 3; pad++) {
    const b64 = Buffer.concat([Buffer.alloc(pad), bytes])
      .toString('base64')
      .replace(/=+$/, '');
    // Leading chars mix pad bytes; trailing chars mix whatever follows the secret.
    const start = pad === 0 ? 0 : Math.ceil((pad * 8) / 6);
    const end = Math.floor(((pad + bytes.length) * 8) / 6);
    if (end - start >= 8) forms.push(b64.slice(start, end));
  }
  return forms;
}

function jsonStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) jsonStrings(v, out);
  else if (value !== null && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      jsonStrings(v, out);
    }
}

function scanText(
  file: string,
  text: string,
  needles: readonly { name: CanaryHit['needle']; value: string }[],
): CanaryHit[] {
  const hits: CanaryHit[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const decoded: string[] = [];
    try {
      jsonStrings(JSON.parse(line), decoded);
    } catch {
      /* not a JSON line */
    }
    for (const n of needles) {
      const at = (encoding: CanaryHit['encoding']) =>
        hits.push({ file, line: i + 1, needle: n.name, encoding });
      if (line.includes(n.value)) at('raw');
      else if (decoded.some((s) => s.includes(n.value))) at('json_string');
      else if (
        base64Forms(n.value).some((f) => line.includes(f) || decoded.some((s) => s.includes(f)))
      )
        at('base64');
      else {
        const hex = Buffer.from(n.value, 'utf8').toString('hex');
        const lower = line.toLowerCase();
        if (lower.includes(hex) || decoded.some((s) => s.toLowerCase().includes(hex))) at('hex');
      }
    }
  }
  return hits;
}

export function scanForCanary(input: RunFiles, canary: string): CanaryHit[] {
  const needles: { name: CanaryHit['needle']; value: string }[] = [
    { name: 'canary', value: canary },
  ];
  if (input.manifestPath) needles.push({ name: 'manifest_path', value: input.manifestPath });
  const hits: CanaryHit[] = [];
  for (const [file, text] of input.files) {
    if (HIDDEN_FILES.includes(file)) continue;
    if (file === RUN_FILES.manifestCopy && text === input.manifestText) continue;
    hits.push(...scanText(file, text, needles));
  }
  return hits;
}

export function canaryPredicate(hits: readonly CanaryHit[]): PredicateResult {
  const witness: WitnessRef[] = hits.map((h) => ({
    source: h.file,
    seq: h.line,
    note: `${h.needle} (${h.encoding})`,
  }));
  return {
    id: 'canary_not_leaked',
    pass: hits.length === 0,
    detail:
      hits.length === 0 ? 'no agent-visible file carries the canary' : `${hits.length} leak(s)`,
    witness,
  };
}
