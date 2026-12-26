/**
 * Observer-effect host smoke (ea-w2) against the real filesystem server (needs npm + registry).
 *   npx tsx scripts/wiretap-observer-effect-smoke.ts [--pkg @modelcontextprotocol/server-filesystem@X]
 *     [--reps 5] [--seed 20261226] [--cell <id>]... [--out report.json]
 * Exit 0: no observer effect in any cell. Exit 1: an observer effect, an inconclusive
 * comparison or a harness error (see the report). Exit 2: the smoke itself failed.
 */

import fs from 'node:fs';
import { runObserverEffectSmoke } from '../packages/reliability-bench/src/wiretap/observerEffectSmoke';

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const cells = process.argv.flatMap((a, i) => (a === '--cell' ? [process.argv[i + 1]] : []));
const pkg = flag('--pkg');
const reps = flag('--reps');
const seed = flag('--seed');
const out = flag('--out');

runObserverEffectSmoke(
  {
    ...(pkg ? { pkg } : {}),
    ...(reps ? { repetitions: Number(reps) } : {}),
    ...(seed ? { seed: Number(seed) } : {}),
    ...(cells.length > 0 ? { cells } : {}),
  },
  (u, done, total) => {
    process.stderr.write(
      `[${done}/${total}] ${u.cell} ${u.condition} rep ${u.rep}: ${u.wallMs.toFixed(0)} ms` +
        `${u.harnessError ? ` harness error: ${u.harnessError}` : ''}\n`,
    );
  },
)
  .then((result) => {
    const text = `${JSON.stringify(result, null, 2)}\n`;
    if (out) fs.writeFileSync(out, text);
    for (const c of result.comparisons) {
      const t = c.timing;
      process.stderr.write(
        `${c.cell} ${c.condition}: ${c.verdict}` +
          ` (median ${t.medianMs.toFixed(0)} vs ${t.baselineMedianMs.toFixed(0)} ms, ` +
          `delta ${t.deltaMs.toFixed(0)}, limit ${t.limitMs.toFixed(0)})` +
          `${c.effects.length > 0 ? ` effects: ${c.effects.join(', ')}` : ''}\n`,
      );
    }
    if (!out) process.stdout.write(text);
    const clean =
      result.summary.observerEffects === 0 &&
      result.summary.inconclusive === 0 &&
      result.summary.harnessErrors === 0;
    process.exit(clean ? 0 : 1);
  })
  .catch((err) => {
    process.stderr.write(`observer-effect smoke failed: ${String(err)}\n`);
    process.exit(2);
  });
