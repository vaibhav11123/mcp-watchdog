#!/usr/bin/env node
/**
 * Station 3 verify runner.
 *
 *   npx tsx scripts/swarm-station3.ts --rerun   (same-machine rerun of the Gemini CLI failure on a fresh seed)
 *   npx tsx scripts/swarm-station3.ts           (derive runs, recompute claims, ledger, curves, verify)
 *   npx tsx scripts/swarm-station3.ts --check
 */
import {
  buildStation3,
  checkStation3,
  rerunStation3,
} from '../packages/reliability-bench/src/swarm/station3Verify';
import { loadDefaultInput } from './swarm-verify';

export async function main(argv: string[], repoRoot = process.cwd()): Promise<number> {
  try {
    if (argv.includes('--check')) {
      checkStation3(repoRoot, loadDefaultInput);
      process.stdout.write(
        `${JSON.stringify({ command: 'swarm:station3', check: true, ok: true })}\n`,
      );
      return 0;
    }
    if (argv.includes('--rerun')) {
      const rerun = await rerunStation3(repoRoot);
      process.stdout.write(
        `${JSON.stringify(
          {
            command: 'swarm:station3',
            rerun: true,
            seed: rerun.seed,
            machineIdentity: rerun.machineIdentity,
            bootCheck: rerun.bootCheck,
            observedFingerprint: rerun.observedFingerprint,
            judgement: rerun.judgement,
            reproduced: rerun.reproduced,
            verdict: rerun.verdict,
          },
          null,
          2,
        )}\n`,
      );
      return 0;
    }
    const packet = buildStation3(repoRoot, loadDefaultInput);
    process.stdout.write(
      `${JSON.stringify(
        {
          command: 'swarm:station3',
          runCount: packet.runCount,
          verdictCounts: packet.verdictCounts,
          verify: packet.verify,
          claims: packet.claims,
          reruns: packet.reruns,
          historicalBoots: packet.historicalBoots,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Station 3 verify failed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
