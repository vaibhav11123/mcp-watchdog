#!/usr/bin/env node
/**
 * MCP-001 / EXP-CAT-02 Scenario B runner (experimental-control hosts).
 * Usage:
 *   npm run reliability-bench -- --host stale-host|refreshing-host|broken-overwrite-host|all
 *   npm run reliability-bench -- --card EXP-CAT-02-stale-overwrite
 */
import fs from 'node:fs';
import path from 'node:path';
import { runCatalogRaceB } from '../packages/reliability-bench/src/scenarios/catalogRace';
import type { HostKind } from '../packages/reliability-bench/src/adapters/hosts';

const ALL_HOSTS: HostKind[] = ['stale-host', 'refreshing-host', 'broken-overwrite-host'];
const CARD_ID = 'EXP-CAT-02-stale-overwrite';

function suffixFor(host: HostKind): string {
  if (host === 'stale-host') return 'stale';
  if (host === 'refreshing-host') return 'refreshing';
  return 'broken-overwrite';
}

function goldName(host: HostKind): string {
  if (host === 'broken-overwrite-host') return 'gold-broken.json';
  if (host === 'refreshing-host') return 'gold-refreshing.json';
  return 'gold-stale.json';
}

function writePack(host: HostKind, result: Awaited<ReturnType<typeof runCatalogRaceB>>): string {
  const outDir = path.join(process.cwd(), 'reproductions', 'MCP-001');
  fs.mkdirSync(outDir, { recursive: true });
  const suffix = suffixFor(host);
  const payload = JSON.stringify(result, null, 2);
  fs.writeFileSync(path.join(outDir, `last-run.${suffix}.json`), payload);
  fs.writeFileSync(
    path.join(outDir, `schedule.${suffix}.json`),
    JSON.stringify(result.schedule, null, 2),
  );
  fs.writeFileSync(
    path.join(outDir, `observation.${suffix}.json`),
    JSON.stringify(result.observation, null, 2),
  );
  fs.writeFileSync(path.join(outDir, 'last-run.json'), payload);
  fs.writeFileSync(path.join(outDir, 'schedule.json'), JSON.stringify(result.schedule, null, 2));
  fs.writeFileSync(
    path.join(outDir, 'observation.json'),
    JSON.stringify(result.observation, null, 2),
  );

  const rawDir = path.join(process.cwd(), 'reports', 'raw');
  fs.mkdirSync(rawDir, { recursive: true });
  fs.writeFileSync(path.join(rawDir, goldName(host)), payload);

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

async function runOne(
  host: HostKind,
  opts?: { resetLedger?: boolean; seed?: number },
): Promise<void> {
  const result = await runCatalogRaceB({ host, seed: opts?.seed ?? 92831 });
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
        gates: result.gates,
        verdict: result.verdict,
        hostFacingCatalog: result.hostFacingCatalog,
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

function loadCardOrThrow(cardId: string): void {
  const cardPath = path.join(process.cwd(), 'reproductions', 'MCP-002', 'experiment-card.yaml');
  if (!fs.existsSync(cardPath)) {
    throw new Error(`experiment card missing: ${cardPath}`);
  }
  const text = fs.readFileSync(cardPath, 'utf8');
  if (!text.includes(`id: ${cardId}`) && !text.includes(`id: ${CARD_ID}`)) {
    throw new Error(`card id mismatch; expected ${cardId} in ${cardPath}`);
  }
}

async function runCard(cardId: string): Promise<void> {
  loadCardOrThrow(cardId);
  let first = true;
  for (const host of ALL_HOSTS) {
    await runOne(host, { resetLedger: first, seed: 92831 });
    first = false;
  }
}

async function main(): Promise<void> {
  const cardIdx = process.argv.indexOf('--card');
  if (cardIdx >= 0) {
    const cardId = process.argv[cardIdx + 1] || CARD_ID;
    await runCard(cardId);
    return;
  }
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
