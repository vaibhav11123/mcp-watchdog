import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanPublicText } from '../../../../packages/reliability-bench/src/hygiene/publicOutput';
import {
  COMMITMENT_REL,
  KEY_REL,
  KEY_SCHEMA,
  SALT_REL,
  TASK_IDS,
  TASK_ORDER,
  buildCommitment,
  checkCitations,
  checkKeyStructure,
  commitmentDigest,
  decodeSalt,
  newSalt,
  verifyCommitment,
  type Json,
} from '../../../../packages/reliability-bench/src/effectiveAccess/p3/key';
import { main } from '../../../../scripts/ea-p3-key';

const SALT = Buffer.alloc(32, 7).toString('base64url');
const PAGE = 'reports/effective-access/console/index.html';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** A synthetic key with the real key's shape; none of its text is the real key. */
function fixtureKey(overrides: Json = {}): Json {
  return {
    schema: KEY_SCHEMA,
    revision: 1,
    status: 'draft',
    decidedBy: null,
    decidedAt: null,
    taskOrder: [...TASK_ORDER],
    page: {
      path: PAGE,
      repointRequired: false,
      sections: {
        headline: { anchor: 'data-first-screen', heading: 'first screen' },
        results: { anchor: 'id="results"', heading: 'Results' },
      },
    },
    materialErrors: [{ id: 'ME1', text: 'reads one figure as another' }],
    tasks: TASK_IDS.map((id) => ({
      id,
      prompt: `Task ${id}: answer the synthetic question.`,
      primaryObjective: `objective-${id}`,
      citations: [
        { section: 'headline', contains: 'Alpha & "beta"' },
        { path: 'data/facts.json', contains: '"count"' },
      ],
      facts: [{ path: 'data/facts.json', field: 'groups.0.count', equals: 3 }],
      elements: [
        { id: `${id}.C1`, kind: 'core', text: 'core' },
        { id: `${id}.L1`, kind: 'limit', text: 'limit' },
        { id: `${id}.X1`, kind: 'credit', text: 'credit' },
      ],
      disqualifiers: [{ id: `${id}.D1`, text: 'disqualifier' }],
      materialErrors: id === 'T6' ? ['ME1'] : [],
    })),
    openDecisions: [{ id: 'OD1', question: 'synthetic?', decision: null }],
    ...overrides,
  };
}

const FILES: Record<string, string> = {
  [PAGE]:
    '<section data-first-screen><h1>Alpha &amp; &quot;beta&quot;</h1></section><section id="results"></section>',
  'data/facts.json': JSON.stringify({ groups: [{ count: 3 }] }),
};
const read = (rel: string): string | null => FILES[rel] ?? null;

describe('ea-p3 salted key commitment', () => {
  it('is sha256 over the salt bytes then the key bytes', () => {
    const bytes = JSON.stringify(fixtureKey());
    const expected = createHash('sha256')
      .update(Buffer.alloc(32, 7))
      .update(Buffer.from(bytes))
      .digest('hex');
    expect(commitmentDigest(SALT, bytes)).toBe(`sha256:${expected}`);
    expect(commitmentDigest(SALT, `${bytes} `)).not.toBe(commitmentDigest(SALT, bytes));
    expect(commitmentDigest(Buffer.alloc(32, 8).toString('base64url'), bytes)).not.toBe(
      commitmentDigest(SALT, bytes),
    );
  });

  it('takes only 32-byte base64url salts and makes fresh ones', () => {
    expect(() => decodeSalt(Buffer.alloc(16).toString('base64url'))).toThrow(/32 bytes/);
    expect(() => decodeSalt('not base64url!')).toThrow(/base64url/);
    const a = newSalt();
    expect(decodeSalt(a)).toHaveLength(32);
    expect(newSalt()).not.toBe(a);
  });

  it('verifies the revealed key and salt, and rounds that started after the commitment', () => {
    const bytes = JSON.stringify(fixtureKey());
    const commitment = buildCommitment(bytes, SALT, '2027-01-01T00:00:00.000Z');
    expect(verifyCommitment(commitment, bytes, SALT)).toEqual({ ok: true, problems: [] });
    expect(verifyCommitment(commitment, bytes.replace('draft', 'signed'), SALT).problems).toEqual([
      'digest of the revealed key and salt does not match the commitment',
    ]);
    expect(verifyCommitment(commitment, bytes, newSalt()).ok).toBe(false);
    const early = { rounds: [{ round: 1, startedAt: '2026-12-31T23:59:00Z' }] };
    expect(verifyCommitment(commitment, bytes, SALT, early).problems).toEqual([
      'round 1 did not start after the commitment',
    ]);
    const late = { rounds: [{ round: 1, startedAt: '2027-01-02T00:00:00Z' }] };
    expect(verifyCommitment(commitment, bytes, SALT, late).ok).toBe(true);
  });

  it('publishes only the digest: no salt, no key text, nothing the public scan flags', () => {
    const bytes = JSON.stringify(fixtureKey());
    const text = JSON.stringify(buildCommitment(bytes, SALT, '2027-01-01T00:00:00.000Z'));
    expect(text).not.toContain(SALT);
    expect(text).not.toContain('synthetic question');
    expect(scanPublicText(text)).toEqual([]);
  });
});

describe('ea-p3 answer key checks', () => {
  it('accepts a well-formed draft', () => {
    expect(checkKeyStructure(fixtureKey())).toEqual({ ok: true, problems: [] });
  });

  it('requires Task 5 last, registered sections and matching ids', () => {
    const key = fixtureKey({ taskOrder: ['T1', 'T2', 'T3', 'T4', 'T5', 'T6'] });
    const tasks = key.tasks as Json[];
    (tasks[1]!.citations as Json[]).push({ section: 'gone', contains: 'x' });
    (tasks[2]!.elements as Json[]).push({ id: 'T2.C9', kind: 'core', text: 'wrong task' });
    tasks[3]!.materialErrors = ['ME9'];
    expect(checkKeyStructure(key).problems).toEqual([
      'taskOrder is not T1, T2, T3, T4, T6, T5 (Task 5 runs last)',
      'T2 cites unregistered page section gone',
      'T3 element T2.C9 does not match T3.C<n>',
      'T4 names unknown material error ME9',
    ]);
  });

  it('signs only with a signer, a time, every ruling and the page re-pointed', () => {
    const unsigned = fixtureKey({
      status: 'signed',
      page: { ...(fixtureKey().page as Json), repointRequired: true },
    });
    expect(checkKeyStructure(unsigned).problems).toEqual([
      'signed key has no decidedBy',
      'signed key has no decidedAt',
      'decision OD1 is unresolved',
      'signed key still has page.repointRequired',
    ]);
    const signed = fixtureKey({
      status: 'signed',
      decidedBy: 'Reviewer',
      decidedAt: '2027-01-01T10:00:00+05:30',
      openDecisions: [{ id: 'OD1', question: 'synthetic?', decision: 'yes' }],
    });
    expect(checkKeyStructure(signed).ok).toBe(true);
  });

  it('resolves page citations through the section map, and facts by field path', () => {
    const results = checkCitations(fixtureKey(), read);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(results).toHaveLength(18);

    const moved = fixtureKey({
      page: {
        path: PAGE,
        sections: { headline: { anchor: 'data-hero' }, results: { anchor: 'id="results"' } },
      },
    });
    expect(checkCitations(moved, read).find((r) => !r.ok)).toMatchObject({
      ref: `${PAGE}#headline`,
      reason: 'anchor data-hero not on page',
    });

    const key = fixtureKey();
    const t1 = (key.tasks as Json[])[0]!;
    t1.citations = [{ section: 'results', contains: 'not there' }];
    t1.facts = [{ path: 'data/facts.json', field: 'groups.0.count', equals: 4 }];
    expect(checkCitations(key, read).filter((r) => !r.ok && r.task === 'T1')).toMatchObject([
      { reason: 'quote not on page' },
      { reason: 'observed 3' },
    ]);
  });
});

describe('ea-p3-key script', () => {
  function repo(): string {
    const dir = tmp('ea-p3-repo-');
    for (const [rel, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    }
    return dir;
  }

  function signedKey(): string {
    return `${JSON.stringify(
      fixtureKey({
        status: 'signed',
        decidedBy: 'Reviewer',
        decidedAt: '2027-01-01T10:00:00+05:30',
        openDecisions: [{ id: 'OD1', question: 'synthetic?', decision: 'yes' }],
      }),
      null,
      2,
    )}\n`;
  }

  it('refuses a key or salt inside the repository', () => {
    const root = repo();
    fs.writeFileSync(path.join(root, 'key.json'), signedKey());
    const priv = tmp('ea-p3-private-');
    expect(
      main(['commit', '--key', path.join(root, 'key.json'), '--salt', path.join(priv, 's')], root),
    ).toBe(1);
    fs.writeFileSync(path.join(priv, 'key.json'), signedKey());
    expect(
      main(['commit', '--key', path.join(priv, 'key.json'), '--salt', path.join(root, 's')], root),
    ).toBe(1);
    expect(fs.existsSync(path.join(root, COMMITMENT_REL))).toBe(false);
  });

  it('refuses to commit a draft key', () => {
    const root = repo();
    const priv = tmp('ea-p3-private-');
    fs.writeFileSync(path.join(priv, 'key.json'), JSON.stringify(fixtureKey()));
    expect(
      main(
        [
          'commit',
          '--key',
          path.join(priv, 'key.json'),
          '--salt',
          path.join(priv, 'salt'),
          '--new-salt',
        ],
        root,
      ),
    ).toBe(1);
  });

  it('commits a signed key, then verifies it once key and salt are revealed', () => {
    const root = repo();
    const priv = tmp('ea-p3-private-');
    const keyPath = path.join(priv, 'key.json');
    const saltPath = path.join(priv, 'salt.txt');
    fs.writeFileSync(keyPath, signedKey());
    expect(main(['check', '--key', keyPath], root)).toBe(0);
    expect(
      main(
        ['commit', '--key', keyPath, '--salt', saltPath, '--new-salt'],
        root,
        new Date('2027-01-01T05:00:00Z'),
      ),
    ).toBe(0);
    const committed = fs.readFileSync(path.join(root, COMMITMENT_REL), 'utf8');
    expect(committed).not.toContain(fs.readFileSync(saltPath, 'utf8').trim());
    expect(scanPublicText(committed)).toEqual([]);

    fs.copyFileSync(keyPath, path.join(root, KEY_REL));
    fs.copyFileSync(saltPath, path.join(root, SALT_REL));
    expect(main(['verify'], root)).toBe(0);
    fs.appendFileSync(path.join(root, KEY_REL), ' ');
    expect(main(['verify'], root)).toBe(1);
  });
});
