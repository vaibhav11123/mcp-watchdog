/**
 * Wire-tap smoke against the real filesystem server (needs npx + registry).
 *   npx tsx scripts/wiretap-filesystem-smoke.ts [--pkg @modelcontextprotocol/server-filesystem@X]
 */

import { runFilesystemSmoke } from '../packages/reliability-bench/src/wiretap/filesystemSmoke';

const pkgIdx = process.argv.indexOf('--pkg');
const pkg = pkgIdx > 0 ? process.argv[pkgIdx + 1] : undefined;

runFilesystemSmoke({ ...(pkg ? { pkg } : {}) })
  .then((result) => {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(result.ok ? 0 : 1);
  })
  .catch((err) => {
    process.stderr.write(`wiretap smoke failed: ${String(err)}\n`);
    process.exit(1);
  });
