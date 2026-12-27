#!/usr/bin/env node
/**
 * Reader-validation answer key: salted commitment and checks. Importable
 * without the vscode module.
 *
 *   npx tsx scripts/ea-p3-key.ts check --key <private key.json>
 *       structure, and every citation and fact against this checkout
 *   npx tsx scripts/ea-p3-key.ts commit --key <private key.json> --salt <private salt file> [--new-salt]
 *       writes reports/effective-access/p3/key-commitment.json (signed keys only)
 *   npx tsx scripts/ea-p3-key.ts verify [--key <key>] [--salt <salt>] [--commitment <file>] [--outcome <file>]
 *       after the reveal: recompute the digest (defaults are the reveal paths under p3/)
 *
 * Before the reveal the key and the salt live outside the repository; commit
 * refuses paths inside the checkout so neither can be committed by accident.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  COMMITMENT_REL,
  KEY_REL,
  OUTCOME_REL,
  SALT_REL,
  buildCommitment,
  checkCitations,
  checkKeyStructure,
  newSalt,
  parseKey,
  verifyCommitment,
} from '../packages/reliability-bench/src/effectiveAccess/p3/key';

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

/** Real path of `file`, resolving symlinks in its nearest existing ancestor (the file may not exist yet). */
function realPath(file: string): string {
  const abs = path.resolve(file);
  if (fs.existsSync(abs)) return fs.realpathSync(abs);
  const parent = path.dirname(abs);
  return parent === abs ? abs : path.join(realPath(parent), path.basename(abs));
}

function insideRepo(repoRoot: string, file: string): boolean {
  const rel = path.relative(realPath(repoRoot), realPath(file));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export function main(argv: string[], repoRoot = process.cwd(), now = new Date()): number {
  const [mode] = argv;
  try {
    if (mode === 'check') {
      const keyPath = flag(argv, '--key');
      if (!keyPath) throw new Error('check needs --key <path>');
      const key = parseKey(fs.readFileSync(keyPath));
      const structure = checkKeyStructure(key);
      const citations = checkCitations(key, (rel) => {
        const abs = path.join(repoRoot, rel);
        return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
      });
      const failed = citations.filter((c) => !c.ok);
      print({
        command: 'ea:p3-key',
        check: true,
        ok: structure.ok && failed.length === 0,
        structure: structure.problems,
        citations: citations.length,
        failed,
      });
      return structure.ok && failed.length === 0 ? 0 : 1;
    }
    if (mode === 'commit') {
      const keyPath = flag(argv, '--key');
      const saltPath = flag(argv, '--salt');
      if (!keyPath || !saltPath) throw new Error('commit needs --key <path> and --salt <path>');
      for (const [what, file] of [
        ['key', keyPath],
        ['salt', saltPath],
      ] as const) {
        if (insideRepo(repoRoot, file)) {
          throw new Error(`the ${what} must stay outside the repository until the reveal: ${file}`);
        }
      }
      const keyBytes = fs.readFileSync(keyPath);
      const key = parseKey(keyBytes);
      const structure = checkKeyStructure(key);
      if (!structure.ok) throw new Error(`key fails its checks: ${structure.problems.join('; ')}`);
      if (key.status !== 'signed') throw new Error('only a signed key is committed');
      if (argv.includes('--new-salt')) {
        if (fs.existsSync(saltPath)) throw new Error(`salt already exists: ${saltPath}`);
        fs.writeFileSync(saltPath, `${newSalt()}\n`, { mode: 0o600 });
      }
      const salt = fs.readFileSync(saltPath, 'utf8');
      const commitment = buildCommitment(keyBytes, salt, now.toISOString());
      const out = path.join(repoRoot, flag(argv, '--out') ?? COMMITMENT_REL);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, `${JSON.stringify(commitment, null, 2)}\n`);
      print({
        command: 'ea:p3-key',
        commit: true,
        ok: true,
        commitment: path.relative(repoRoot, out),
        digest: commitment.digest,
      });
      return 0;
    }
    if (mode === 'verify') {
      const at = (name: string, fallback: string): string =>
        path.resolve(repoRoot, flag(argv, name) ?? fallback);
      const outcomePath = flag(argv, '--outcome') ?? OUTCOME_REL;
      const outcomeAbs = path.resolve(repoRoot, outcomePath);
      const commitment = JSON.parse(
        fs.readFileSync(at('--commitment', COMMITMENT_REL), 'utf8'),
      ) as unknown;
      const verdict = verifyCommitment(
        commitment,
        fs.readFileSync(at('--key', KEY_REL)),
        fs.readFileSync(at('--salt', SALT_REL), 'utf8'),
        fs.existsSync(outcomeAbs)
          ? (JSON.parse(fs.readFileSync(outcomeAbs, 'utf8')) as unknown)
          : undefined,
      );
      print({ command: 'ea:p3-key', verify: true, ...verdict });
      return verdict.ok ? 0 : 1;
    }
    throw new Error('usage: ea-p3-key.ts check | commit | verify (see the header)');
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'ea-p3-key failed'}\n`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
