/**
 * Reader-validation answer key (plan step `ea-p3-reader-validation`):
 * structure checks and the salted commitment. Importable without the vscode
 * module.
 *
 * The key stays private until the round is scored. Before the first reader,
 * only `key-commitment.json` lands on main: `sha256(salt || key bytes)`, so
 * the digest reveals nothing about the key and the key cannot change unseen.
 * After scoring, the key and the salt are published and `verifyCommitment`
 * recomputes the digest from them.
 */

import { createHash, randomBytes } from 'node:crypto';

export type Json = Record<string, unknown>;

export const KEY_SCHEMA = 'mcp-watchdog/effective-access-reader-key/v2';
export const COMMITMENT_SCHEMA = 'mcp-watchdog/effective-access-reader-key-commitment/v1';
export const COMMITMENT_ALGORITHM = 'sha256(salt || key bytes)';
export const SALT_BYTES = 32;
export const TASK_ORDER = ['T1', 'T2', 'T3', 'T4', 'T6', 'T5'] as const;
export const TASK_IDS = ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'] as const;

export const P3_DIR = 'reports/effective-access/p3';
export const KEY_REL = `${P3_DIR}/answer-key.json`;
export const SALT_REL = `${P3_DIR}/key-salt.txt`;
export const COMMITMENT_REL = `${P3_DIR}/key-commitment.json`;
export const OUTCOME_REL = `${P3_DIR}/outcome.json`;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recs(value: unknown): Json[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A fresh salt, base64url so it never reads as a bare hex digest in public output. */
export function newSalt(): string {
  return randomBytes(SALT_BYTES).toString('base64url');
}

export function decodeSalt(salt: string): Buffer {
  const trimmed = salt.trim();
  if (!/^[A-Za-z0-9_-]+$/.test(trimmed)) {
    throw new Error('salt is not base64url');
  }
  const bytes = Buffer.from(trimmed, 'base64url');
  if (bytes.length !== SALT_BYTES) {
    throw new Error(`salt must decode to ${SALT_BYTES} bytes, got ${bytes.length}`);
  }
  return bytes;
}

/** `sha256:<hex>` over the salt bytes followed by the key file bytes, exactly as stored. */
export function commitmentDigest(salt: string, keyBytes: Buffer | string): string {
  const hash = createHash('sha256');
  hash.update(decodeSalt(salt));
  hash.update(typeof keyBytes === 'string' ? Buffer.from(keyBytes, 'utf8') : keyBytes);
  return `sha256:${hash.digest('hex')}`;
}

export interface Commitment {
  readonly schema: typeof COMMITMENT_SCHEMA;
  readonly workOrder: 'ea-p3-reader-validation';
  readonly algorithm: typeof COMMITMENT_ALGORITHM;
  readonly salt: {
    readonly bytes: number;
    readonly encoding: 'base64url';
    readonly revealAt: string;
  };
  readonly key: { readonly schema: string; readonly revision: number; readonly revealAt: string };
  readonly digest: string;
  readonly committedAt: string;
  readonly rule: string;
}

export function buildCommitment(
  keyBytes: Buffer | string,
  salt: string,
  committedAt: string,
): Commitment {
  const key = parseKey(keyBytes);
  return {
    schema: COMMITMENT_SCHEMA,
    workOrder: 'ea-p3-reader-validation',
    algorithm: COMMITMENT_ALGORITHM,
    salt: { bytes: SALT_BYTES, encoding: 'base64url', revealAt: SALT_REL },
    key: { schema: str(key.schema), revision: Number(key.revision) || 0, revealAt: KEY_REL },
    digest: commitmentDigest(salt, keyBytes),
    committedAt,
    rule: 'Committed before the first reader. The key and the salt stay private until every reader of the round is scored; then both land at revealAt and the digest is recomputed from them.',
  };
}

export interface Verdict {
  readonly ok: boolean;
  readonly problems: string[];
}

/** Recomputes the digest from the revealed key and salt; with an outcome, also checks round timing. */
export function verifyCommitment(
  commitment: unknown,
  keyBytes: Buffer | string,
  salt: string,
  outcome?: unknown,
): Verdict {
  const problems: string[] = [];
  if (!isRecord(commitment) || commitment.schema !== COMMITMENT_SCHEMA) {
    return { ok: false, problems: ['commitment schema is not ' + COMMITMENT_SCHEMA] };
  }
  if (commitment.algorithm !== COMMITMENT_ALGORITHM) {
    problems.push(`commitment algorithm is not ${COMMITMENT_ALGORITHM}`);
  }
  let digest = '';
  try {
    digest = commitmentDigest(salt, keyBytes);
  } catch (error) {
    problems.push(error instanceof Error ? error.message : 'salt could not be decoded');
  }
  if (digest && digest !== commitment.digest) {
    problems.push('digest of the revealed key and salt does not match the commitment');
  }
  if (outcome !== undefined) {
    const committedAt = Date.parse(str(commitment.committedAt));
    if (Number.isNaN(committedAt)) problems.push('commitment has no valid committedAt');
    for (const round of recs(isRecord(outcome) ? outcome.rounds : undefined)) {
      const startedAt = Date.parse(str(round.startedAt));
      if (Number.isNaN(startedAt) || !(startedAt > committedAt)) {
        problems.push(`round ${String(round.round)} did not start after the commitment`);
      }
    }
  }
  return { ok: problems.length === 0, problems };
}

export function parseKey(keyBytes: Buffer | string): Json {
  const value = JSON.parse(
    typeof keyBytes === 'string' ? keyBytes : keyBytes.toString('utf8'),
  ) as unknown;
  if (!isRecord(value)) throw new Error('answer key is not a JSON object');
  return value;
}

/**
 * Structure of a key: six tasks, T5 asked last, element and disqualifier ids
 * that match their task, page citations that name a registered section, and,
 * for a signed key, a signer, a time and a ruling on every open decision.
 */
export function checkKeyStructure(key: Json): Verdict {
  const problems: string[] = [];
  if (key.schema !== KEY_SCHEMA) problems.push(`schema is not ${KEY_SCHEMA}`);
  const tasks = recs(key.tasks);
  const ids = tasks.map((t) => str(t.id));
  if (JSON.stringify(ids) !== JSON.stringify(TASK_IDS)) {
    problems.push(`tasks are not ${TASK_IDS.join(', ')}`);
  }
  const order = (Array.isArray(key.taskOrder) ? key.taskOrder : []).map(str);
  if (JSON.stringify(order) !== JSON.stringify(TASK_ORDER)) {
    problems.push(`taskOrder is not ${TASK_ORDER.join(', ')} (Task 5 runs last)`);
  }
  const page = isRecord(key.page) ? key.page : {};
  const sections = isRecord(page.sections) ? page.sections : {};
  for (const [id, section] of Object.entries(sections)) {
    if (!isRecord(section) || !str(section.anchor)) {
      problems.push(`page section ${id} has no anchor`);
    }
  }
  const materialErrors = new Set(recs(key.materialErrors).map((m) => str(m.id)));
  for (const task of tasks) {
    const id = str(task.id);
    if (!str(task.prompt)) problems.push(`${id} has no prompt`);
    if (!str(task.primaryObjective)) problems.push(`${id} has no primaryObjective`);
    const elements = recs(task.elements);
    for (const kind of ['core', 'limit']) {
      if (!elements.some((e) => e.kind === kind)) problems.push(`${id} has no ${kind} element`);
    }
    for (const e of elements) {
      const prefix = e.kind === 'core' ? 'C' : e.kind === 'limit' ? 'L' : 'X';
      if (!new RegExp(`^${id}\\.${prefix}\\d+$`).test(str(e.id))) {
        problems.push(`${id} element ${str(e.id)} does not match ${id}.${prefix}<n>`);
      }
    }
    for (const d of recs(task.disqualifiers)) {
      if (!new RegExp(`^${id}\\.D\\d+$`).test(str(d.id))) {
        problems.push(`${id} disqualifier ${str(d.id)} does not match ${id}.D<n>`);
      }
    }
    for (const c of recs(task.citations)) {
      if (
        c.section !== undefined &&
        !Object.prototype.hasOwnProperty.call(sections, str(c.section))
      ) {
        problems.push(`${id} cites unregistered page section ${str(c.section)}`);
      }
      if (c.section === undefined && !str(c.path)) {
        problems.push(`${id} has a citation with neither section nor path`);
      }
    }
    for (const m of (Array.isArray(task.materialErrors) ? task.materialErrors : []).map(str)) {
      if (!materialErrors.has(m)) problems.push(`${id} names unknown material error ${m}`);
    }
  }
  if (key.status === 'signed') {
    if (!str(key.decidedBy)) problems.push('signed key has no decidedBy');
    if (Number.isNaN(Date.parse(str(key.decidedAt)))) problems.push('signed key has no decidedAt');
    for (const d of recs(key.openDecisions)) {
      if (!str(d.decision)) problems.push(`decision ${str(d.id)} is unresolved`);
    }
    if (isRecord(key.page) && key.page.repointRequired === true) {
      problems.push('signed key still has page.repointRequired');
    }
  }
  return { ok: problems.length === 0, problems };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Reads a dotted path such as `e1.totals.boundary.scored` or `finding.hosts.0.host`. */
export function fieldAt(value: unknown, field: string): unknown {
  let current: unknown = value;
  for (const part of field.split('.')) {
    if (Array.isArray(current)) current = current[Number(part)];
    else if (isRecord(current)) current = current[part];
    else return undefined;
  }
  return current;
}

export interface CitationResult {
  readonly task: string;
  readonly ref: string;
  readonly contains: string;
  readonly ok: boolean;
  readonly reason?: string;
}

/**
 * Checks every citation and fact against the files it names. `read` returns
 * a repository file's text, or null when it does not exist. Page citations
 * resolve through `page.sections`, so a redesigned page needs only that map
 * and any changed quotes updated.
 */
export function checkCitations(key: Json, read: (rel: string) => string | null): CitationResult[] {
  const page = isRecord(key.page) ? key.page : {};
  const pagePath = str(page.path);
  const sections = isRecord(page.sections) ? page.sections : {};
  const cache = new Map<string, string | null>();
  const text = (rel: string): string | null => {
    if (!cache.has(rel)) {
      const raw = read(rel);
      cache.set(rel, raw === null ? null : decodeEntities(raw));
    }
    return cache.get(rel)!;
  };
  const results: CitationResult[] = [];
  for (const task of recs(key.tasks)) {
    const id = str(task.id);
    for (const c of recs(task.citations)) {
      const contains = decodeEntities(str(c.contains));
      if (c.section !== undefined) {
        const section = sections[str(c.section)];
        const anchor = isRecord(section) ? str(section.anchor) : '';
        const body = text(pagePath);
        const ref = `${pagePath}#${str(c.section)}`;
        if (body === null) {
          results.push({ task: id, ref, contains, ok: false, reason: 'page missing' });
        } else if (!anchor || !body.includes(anchor)) {
          results.push({
            task: id,
            ref,
            contains,
            ok: false,
            reason: `anchor ${anchor} not on page`,
          });
        } else if (contains && !body.includes(contains)) {
          results.push({ task: id, ref, contains, ok: false, reason: 'quote not on page' });
        } else {
          results.push({ task: id, ref, contains, ok: true });
        }
        continue;
      }
      const rel = str(c.path);
      const body = text(rel);
      if (body === null) {
        results.push({ task: id, ref: rel, contains, ok: false, reason: 'file missing' });
      } else if (contains && !body.includes(contains)) {
        results.push({ task: id, ref: rel, contains, ok: false, reason: 'quote not in file' });
      } else {
        results.push({ task: id, ref: rel, contains, ok: true });
      }
    }
    for (const f of recs(task.facts)) {
      const rel = str(f.path);
      const raw = read(rel);
      const ref = `${rel}:${str(f.field)}`;
      const expected = JSON.stringify(f.equals);
      if (raw === null) {
        results.push({ task: id, ref, contains: expected, ok: false, reason: 'file missing' });
        continue;
      }
      let observed: unknown;
      try {
        observed = fieldAt(JSON.parse(raw) as unknown, str(f.field));
      } catch {
        results.push({ task: id, ref, contains: expected, ok: false, reason: 'not JSON' });
        continue;
      }
      results.push(
        JSON.stringify(observed) === expected
          ? { task: id, ref, contains: expected, ok: true }
          : {
              task: id,
              ref,
              contains: expected,
              ok: false,
              reason: `observed ${JSON.stringify(observed)}`,
            },
      );
    }
  }
  return results;
}
