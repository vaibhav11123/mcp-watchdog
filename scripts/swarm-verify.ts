#!/usr/bin/env node
/**
 * Swarm verify CLI.
 *
 *   npm run swarm:verify
 *
 * Fail closed on unsupported claims and the M007 rejection cases.
 */
import fs from 'node:fs';
import path from 'node:path';
import { verifySwarm, type VerifyInput } from '../packages/reliability-bench/src/swarm/verify';

function readJson(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
}

function loadDefaultInput(repoRoot: string): VerifyInput {
  const claimsPath = path.join(repoRoot, 'reports', 'swarm-study', 'claims.json');
  const claimsFile = fs.existsSync(claimsPath)
    ? (readJson(claimsPath) as { claims?: Record<string, { status?: string; statement?: string }> })
    : { claims: {} };
  const claims = Object.entries(claimsFile.claims ?? {}).map(([id, row]) => ({
    id,
    status: row.status ?? 'unmeasured',
    statement: row.statement,
  }));
  return {
    claims,
    packets: [],
    ledgerRunIds: [],
    curves: [],
    texts: [],
  };
}

export function main(argv: string[], repoRoot = process.cwd()): number {
  const inputFlag = argv.indexOf('--input');
  const input =
    inputFlag >= 0 && argv[inputFlag + 1]
      ? (readJson(path.resolve(repoRoot, argv[inputFlag + 1]!)) as VerifyInput)
      : loadDefaultInput(repoRoot);
  const result = verifySwarm(input);
  if (!result.ok) {
    for (const reason of result.reasons) {
      process.stderr.write(`${reason}\n`);
    }
    return 1;
  }
  process.stdout.write('swarm verify passed\n');
  return 0;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
