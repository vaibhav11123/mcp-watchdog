#!/usr/bin/env node
/**
 * Scripted-fixture calibration for M011, M012, and M013.
 *
 *   npx tsx scripts/swarm-calibrate.ts --id M011
 *   npx tsx scripts/swarm-calibrate.ts --check --id M011
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  calibrate,
  calibrationPacketPath,
  checkCalibrationPacket,
  type CalibrationId,
} from '../packages/reliability-bench/src/swarm/calibrate';

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) {
    return undefined;
  }
  return argv[index + 1];
}

function parseId(value: string | undefined): CalibrationId {
  if (value === 'M011' || value === 'M012' || value === 'M013') {
    return value;
  }
  throw new Error('missing or unknown --id; expected M011, M012, or M013');
}

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  try {
    const id = parseId(flagValue(argv, '--id'));
    if (argv.includes('--check')) {
      const abs = path.join(repoRoot, calibrationPacketPath(id));
      const packet = JSON.parse(fs.readFileSync(abs, 'utf8')) as unknown;
      checkCalibrationPacket(id, packet);
      process.stdout.write(
        `${JSON.stringify({ command: 'swarm:calibrate', check: id, ok: true })}\n`,
      );
      return 0;
    }
    const packet = await calibrate(repoRoot, id);
    process.stdout.write(
      `${JSON.stringify(
        {
          command: 'swarm:calibrate',
          id,
          kind: packet.kind,
          machineId: packet.machineId,
          runId: packet.runId,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'calibration failed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
