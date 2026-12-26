/**
 * Reads the frozen expectations and the 44 historical packets from a checkout.
 * The only file I/O in the classifier; read-only.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  HISTORICAL_EXPECTATIONS_REL,
  parseFrozenExpectations,
  type FrozenHistoricalExpectations,
} from './expectations';
import {
  verifyHistoricalRuns,
  type HistoricalRunInput,
  type HistoricalVerification,
} from './verifier';

export const HISTORICAL_PACKETS_REL = 'reproductions/swarm-study/station3/runs';

function readJson(abs: string): unknown {
  return JSON.parse(fs.readFileSync(abs, 'utf8')) as unknown;
}

function insideRepo(rel: string): boolean {
  return rel !== '' && !path.isAbsolute(rel) && !rel.split(/[\\/]/).includes('..');
}

export function loadFrozenHistoricalExpectations(repoRoot: string): FrozenHistoricalExpectations {
  return parseFrozenExpectations(
    fs.readFileSync(path.join(repoRoot, HISTORICAL_EXPECTATIONS_REL), 'utf8'),
  );
}

/** Packet and source of every frozen run that exists on disk. */
export function loadHistoricalRunInputs(
  repoRoot: string,
  expectations: FrozenHistoricalExpectations,
): HistoricalRunInput[] {
  const inputs: HistoricalRunInput[] = [];
  for (const run of expectations.runs) {
    const packetPath = path.join(repoRoot, HISTORICAL_PACKETS_REL, run.run_id, 'packet.json');
    if (!fs.existsSync(packetPath)) continue;
    const packet = readJson(packetPath);
    const sourceRel =
      typeof packet === 'object' && packet !== null
        ? (packet as Record<string, unknown>).sourcePath
        : undefined;
    const sourcePath =
      typeof sourceRel === 'string' && insideRepo(sourceRel)
        ? path.join(repoRoot, sourceRel)
        : undefined;
    const source = sourcePath && fs.existsSync(sourcePath) ? readJson(sourcePath) : undefined;
    inputs.push({ run_id: run.run_id, packet, ...(source === undefined ? {} : { source }) });
  }
  return inputs;
}

/** Verify the checkout's historical packets against the frozen expectations. */
export function verifyHistoricalPackets(repoRoot: string): HistoricalVerification {
  const expectations = loadFrozenHistoricalExpectations(repoRoot);
  return verifyHistoricalRuns(expectations, loadHistoricalRunInputs(repoRoot, expectations));
}
