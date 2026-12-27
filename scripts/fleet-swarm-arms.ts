#!/usr/bin/env node
/**
 * Fleet Doctor FD-10: qualify Gemini CLI swarm mechanics and run the swarm
 * arms (D3 static workers, D4 native Gemini CLI subagents) on the development
 * split, scripted model tier, each episode scored by the oracle.
 *
 *   npx tsx scripts/fleet-swarm-arms.ts [--arms D3,D4] [--k 1,2,4,8]
 *       [--episodes S1-01,S3-02] [--skip-qualify] [--out <file>]
 *
 * Zero live-model use: every model reply comes from the scripted diagnoser.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createNativeSwarmDriver,
  createStaticWorkersDriver,
  runArmEpisode,
} from '../packages/reliability-bench/src/fleetDoctor/arms';
import {
  SWARM_ARMS_SCHEMA,
  agentWindows,
  peakOverlappingAgents,
  summarizeSwarmRuns,
  type CallTiming,
  type SwarmArmRun,
} from '../packages/reliability-bench/src/fleetDoctor/arms/swarmRuns';
import { generateSplit } from '../packages/reliability-bench/src/fleetDoctor/scenario/generate';
import { qualifyGeminiSwarm } from '../packages/reliability-bench/src/swarm/qualify';
import { FREE_LIVE_ROUTES } from '../packages/reliability-bench/src/swarm/qualifyGemini';

const CAMPAIGN_SEED = 20261227;
const DEFAULT_OUT = 'reports/fleet-doctor/swarm-arms/scripted-dev.json';

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function jsonl<T>(file: string): T[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as T);
}

function istStamp(d: Date): string {
  const ist = new Date(d.getTime() + 330 * 60_000);
  return `${ist.toISOString().slice(0, 16).replace('T', ' ')} IST`;
}

export async function main(
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
): Promise<number> {
  const arms = (flag(argv, '--arms') ?? 'D3,D4').split(',') as ('D3' | 'D4')[];
  const ks = (flag(argv, '--k') ?? '1,2,4,8').split(',').map(Number);
  const only = flag(argv, '--episodes')?.split(',');
  const out = path.resolve(repoRoot, flag(argv, '--out') ?? DEFAULT_OUT);
  const manifests = generateSplit('development', { campaignSeed: CAMPAIGN_SEED }).filter(
    (m) => !only || only.some((e) => m.episode_id.endsWith(e)),
  );

  const qualification = argv.includes('--skip-qualify')
    ? null
    : await qualifyGeminiSwarm({ repoRoot }, FREE_LIVE_ROUTES);

  const runs: SwarmArmRun[] = [];
  for (const arm of arms)
    for (const k of ks)
      for (const manifest of manifests) {
        const driver =
          arm === 'D3'
            ? createStaticWorkersDriver({ workers: k })
            : createNativeSwarmDriver({ repoRoot, children: k });
        const t0 = Date.now();
        const result = await runArmEpisode({ manifest, driver, repoRoot, keep: true });
        const dir = result.runDir ?? '';
        const calls = jsonl<CallTiming>(path.join(dir, 'tool-calls.jsonl'));
        const events = jsonl<{ kind: string; action?: string }>(path.join(dir, 'arm-events.jsonl'));
        const member = arm === 'D3' ? /^d3-worker-/ : /^d4-child-/;
        const count = (action: string) =>
          events.filter((e) => e.kind === 'delegation' && e.action === action).length;
        const metric = (id: string) =>
          (result.verdict.metrics as Record<string, { value?: number } | undefined> | undefined)?.[
            id
          ]?.value ?? null;
        runs.push({
          episode_id: manifest.episode_id,
          arm,
          k,
          end_to_end_correct: result.end_to_end_correct,
          diagnosis_recall: metric('diagnosis_recall'),
          diagnosis_precision: metric('diagnosis_precision'),
          root_cause_accuracy: metric('root_cause_accuracy'),
          failed_predicates: (result.verdict.predicates ?? [])
            .filter((p) => !p.pass)
            .map((p) => p.id),
          phase_status: {
            initial: result.phases.initial.status,
            final: result.phases.final.status,
          },
          diagnostic_calls: result.usage.diagnostic_calls,
          model_requests: result.usage.model_requests,
          input_tokens: result.usage.input_tokens,
          output_tokens: result.usage.output_tokens,
          agents: Object.keys(result.usage.diagnostic_calls_by_agent).sort(),
          peak_overlapping_agents: peakOverlappingAgents(
            agentWindows(calls, result.phases, (id) => member.test(id)),
          ),
          delegation: {
            assigned: count('assign'),
            completed: count('complete'),
            failed: count('fail'),
          },
          wall_ms: Date.now() - t0,
        });
        if (dir) fs.rmSync(dir, { recursive: true, force: true });
        const r = runs.at(-1)!;
        process.stderr.write(
          `${arm} k=${k} ${manifest.episode_id} correct=${r.end_to_end_correct} peak=${r.peak_overlapping_agents.initial}/${r.peak_overlapping_agents.final} ${r.wall_ms}ms\n`,
        );
      }

  const now = new Date();
  const packet = {
    schema: SWARM_ARMS_SCHEMA,
    work_order: 'FD-10',
    split: 'development',
    campaign_seed: CAMPAIGN_SEED,
    model_tier: 'scripted',
    live_model_requests: 0,
    checkedAt: now.toISOString(),
    checkedAtIst: istStamp(now),
    machine: {
      platform: `${os.platform()} ${os.release()}`,
      cpus: os.cpus().length,
      node: process.version,
    },
    qualification,
    summary: summarizeSwarmRuns(runs),
    runs,
  };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(packet, null, 2)}\n`);
  process.stdout.write(
    `${JSON.stringify({ command: 'fleet-swarm-arms', out: path.relative(repoRoot, out), summary: packet.summary }, null, 2)}\n`,
  );
  return runs.every((r) => r.end_to_end_correct) ? 0 : 1;
}

if (require.main === module) {
  void main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
