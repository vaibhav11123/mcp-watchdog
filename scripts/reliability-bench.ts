#!/usr/bin/env node
/**
 * First vertical slice runner — catalog race Scenario B.
 * Usage: npm run reliability-bench -- --host stale-host|refreshing-host|both
 */
import fs from 'node:fs';
import path from 'node:path';
import { runCatalogRaceB } from '../packages/reliability-bench/src/scenarios/catalogRace';
import type { HostKind } from '../packages/reliability-bench/src/adapters/hosts';

function writePack(host: HostKind, result: Awaited<ReturnType<typeof runCatalogRaceB>>): string {
  const outDir = path.join(process.cwd(), 'reproductions', 'MCP-001');
  fs.mkdirSync(outDir, { recursive: true });
  const suffix = host === 'stale-host' ? 'stale' : 'refreshing';
  fs.writeFileSync(path.join(outDir, `last-run.${suffix}.json`), JSON.stringify(result, null, 2));
  fs.writeFileSync(
    path.join(outDir, `schedule.${suffix}.json`),
    JSON.stringify(result.schedule, null, 2),
  );
  fs.writeFileSync(
    path.join(outDir, `observation.${suffix}.json`),
    JSON.stringify(result.observation, null, 2),
  );
  // Canonical names point at the host requested for this invocation (last wins if both).
  fs.writeFileSync(path.join(outDir, 'last-run.json'), JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(outDir, 'schedule.json'), JSON.stringify(result.schedule, null, 2));
  fs.writeFileSync(
    path.join(outDir, 'observation.json'),
    JSON.stringify(result.observation, null, 2),
  );
  return outDir;
}

function appendKeepKill(
  result: Awaited<ReturnType<typeof runCatalogRaceB>>,
  opts?: { reset?: boolean },
): void {
  const ledgerPath = path.join(process.cwd(), 'reports', 'keep-kill-ledger.jsonl');
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  if (opts?.reset) {
    fs.writeFileSync(ledgerPath, '');
  }
  const rows = [
    {
      id: 'A1-notify-only',
      scenario: 'MCP-001-B',
      client: result.host,
      vs: 'server_truth',
      missedNewTool: result.policies.notifyOnly.missedNewTool,
      decision: result.policies.notifyOnly.missedNewTool ? 'kill' : 'narrow',
      reason: result.policies.notifyOnly.missedNewTool
        ? 'Misses gamma when notify is ignored / no re-list under Scenario B'
        : 'Sees gamma when host refreshes after notify; still fragile alone',
    },
    {
      id: 'A2-poll-only',
      scenario: 'MCP-001-B',
      client: result.host,
      vs: 'server_truth',
      missedNewTool: result.policies.pollOnly.missedNewTool,
      decision: 'narrow',
      reason:
        'Catches missed notifies against server truth; overhead not measured — anti-entropy component only',
    },
    {
      id: 'A3-hybrid',
      scenario: 'MCP-001-B',
      client: result.host,
      vs: 'server_truth',
      missedNewTool: result.policies.hybrid.missedNewTool,
      decision: result.policies.hybrid.missedNewTool ? 'kill' : 'keep-candidate',
      reason: result.policies.hybrid.missedNewTool
        ? 'Failed to converge on gamma'
        : 'Notify + poll converges on gamma; still needs generation fence + anti-starvation before product merge',
    },
  ];
  const line = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.appendFileSync(ledgerPath, line);
}

async function runOne(host: HostKind, opts?: { resetLedger?: boolean }): Promise<void> {
  const result = await runCatalogRaceB({ host, seed: 92831 });
  const outDir = writePack(host, result);
  appendKeepKill(result, { reset: opts?.resetLedger === true });
  process.stdout.write(
    `${JSON.stringify(
      {
        ok: true,
        host: result.host,
        serverTools: result.serverTools,
        hostFinalTools: result.hostFinalTools,
        observation: result.observation,
        policies: result.policies,
        wrote: outDir,
      },
      null,
      2,
    )}\n`,
  );
}

async function main(): Promise<void> {
  const idx = process.argv.indexOf('--host');
  const raw = idx >= 0 ? process.argv[idx + 1] : 'both';
  if (raw === 'both') {
    await runOne('stale-host', { resetLedger: true });
    await runOne('refreshing-host');
    return;
  }
  const host: HostKind = raw === 'refreshing-host' ? 'refreshing-host' : 'stale-host';
  await runOne(host, { resetLedger: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
