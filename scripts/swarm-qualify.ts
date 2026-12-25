#!/usr/bin/env node
/**
 * Native-runtime qualification for M016.
 *
 *   npx tsx scripts/swarm-qualify.ts
 *
 * A missing host fails. Fixture packets are not written.
 */
import { qualifyAll } from '../packages/reliability-bench/src/swarm/qualify';

export async function main(repoRoot = process.cwd()): Promise<number> {
  try {
    const packets = await qualifyAll(repoRoot);
    process.stdout.write(
      `${JSON.stringify(
        {
          command: 'swarm:qualify',
          hosts: packets.map((packet) => ({
            host: packet.host,
            version: packet.version,
            observedTools: packet.observedTools.length,
            usedTools: packet.usedTools,
            observation: packet.observation,
            cancelEvidence: packet.cancelEvidence,
          })),
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'qualification failed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
