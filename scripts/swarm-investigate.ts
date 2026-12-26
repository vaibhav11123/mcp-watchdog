#!/usr/bin/env node
/**
 * M019 interactive investigation CLI. Importable without the vscode module.
 *
 *   npm run swarm:investigate -- --write       (generate the HTML, traces, frames, recording)
 *   npm run swarm:investigate                  (regenerate in memory and compare with the stored files)
 *   npm run swarm:investigate -- --lookcheck   (the stored lookcheck describes the current HTML)
 */
import {
  checkLookcheck,
  checkM019,
  writeM019,
} from '../packages/reliability-bench/src/swarm/investigationM019';
import { loadDefaultInput } from './swarm-verify';

export function main(argv: string[], repoRoot = process.cwd()): number {
  try {
    if (argv.includes('--lookcheck')) {
      const screenshots = checkLookcheck(repoRoot);
      process.stdout.write(
        `${JSON.stringify({ command: 'swarm:investigate', lookcheck: true, ok: true, screenshots })}\n`,
      );
      return 0;
    }
    const write = argv.includes('--write');
    const result = write
      ? { files: writeM019(repoRoot, loadDefaultInput), recordingReencoded: true }
      : checkM019(repoRoot, loadDefaultInput);
    if (!result.recordingReencoded) {
      throw new Error('the recording was not re-encoded, so check mode cannot vouch for it');
    }
    process.stdout.write(
      `${JSON.stringify({ command: 'swarm:investigate', write, check: !write, ok: true, ...result })}\n`,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'swarm investigate failed closed';
    process.stderr.write(`${message}\n`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
