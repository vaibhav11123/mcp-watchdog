#!/usr/bin/env node
/**
 * MCP-001 Scenario B runner (experimental-control hosts).
 * Usage: npm run reliability-bench -- --host stale-host|refreshing-host|broken-overwrite-host|all
 */
import fs from 'node:fs';
import path from 'node:path';
import { runCatalogRaceB } from '../packages/reliability-bench/src/scenarios/catalogRace';
import type { HostKind } from '../packages/reliability-bench/src/adapters/hosts';

const ALL_HOSTS: HostKind[] = ['stale-host', 'refreshing-host', 'broken-overwrite-host'];

function suffixFor(host: HostKind): string {
  if (host === 'stale-host') return 'stale';
  if (host === 'refreshing-host') return 'refreshing';
  return 'broken-overwrite';
}

function writePack(host: HostKind, result: Awaited<ReturnType<typeof runCatalogRaceB>>): string {
  const outDir = path.join(process.cwd(), 'reproductions', 'MCP-001');
  fs.mkdirSync(outDir, { recursive: true });
  const suffix = suffixFor(host);
  fs.writeFileSync(path.join(outDir, `last-run.${suffix}.json`), JSON.stringify(result, null, 2));
  fs.writeFileSync(
    path.join(outDir, `schedule.${suffix}.json`),
    JSON.stringify(result.schedule, null, 2),
  );
  fs.writeFileSync(
    path.join(outDir, `observation.${suffix}.json`),
    JSON.stringify(result.observation, null, 2),
  );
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
  if (opts?.reset) fs.writeFileSync(ledgerPath, '');
  const rows = [result.policies.notifyOnly, result.policies.pollOnly, result.policies.hybrid].map(
    (p) => ({
      id: p.id,
      scenario: 'MCP-001-B',
      client: result.host,
      hostRole: result.hostRole,
      vs: 'mcp_probe',
      missedNewTool: p.metrics.missedNewTool,
      protocolRequests: p.metrics.protocolRequests,
      discoveryLatencyMs: p.metrics.discoveryLatencyMs,
      decision: p.decision,
      note:
        p.id === 'A3-hybrid'
          ? 'measure only — do not crown until fault-injection comparison completes'
          : undefined,
    }),
  );
  fs.appendFileSync(ledgerPath, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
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
        hostRole: result.hostRole,
        serverTools: result.serverTools,
        hostFinalTools: result.hostFinalTools,
        observation: result.observation,
        barrierOutcomes: result.barrierOutcomes,
        policies: result.policies,
        wrote: outDir,
      },
      null,
      2,
    )}\n`,
  );
}

function parseHost(raw: string | undefined): HostKind | 'all' {
  if (!raw || raw === 'all' || raw === 'both') return 'all';
  if (raw === 'refreshing-host' || raw === 'stale-host' || raw === 'broken-overwrite-host') {
    return raw;
  }
  return 'stale-host';
}

async function main(): Promise<void> {
  const idx = process.argv.indexOf('--host');
  const parsed = parseHost(idx >= 0 ? process.argv[idx + 1] : 'all');
  if (parsed === 'all') {
    let first = true;
    for (const host of ALL_HOSTS) {
      await runOne(host, { resetLedger: first });
      first = false;
    }
    return;
  }
  await runOne(parsed, { resetLedger: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
