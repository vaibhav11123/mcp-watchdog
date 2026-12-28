/**
 * Runs protocol arms on generated episodes and scores each run with the
 * oracle (FD-09).
 *
 *   npx tsx packages/reliability-bench/src/fleetDoctor/arms/main.ts \
 *     [--arms D0,D1,D2,D5,D6] [--recovery selective|broad] [--split development] \
 *     [--per-family N] [--campaign-seed N] [--episode S2/0[,S3/1...]] [--out results.json]
 *
 * The arms here are D0 and the scripted-tier D1, D2, D5 and D6 (D6 on the
 * pinned Gemini CLI host, behind a scripted Gemini API); no live model is
 * used. `--recovery broad` runs the evidence-aware arms with the broad-restart
 * comparator (the recovery ablation). Held-out splits are refused.
 * Prints one line per run and a per-arm summary. Exit 0 when every run was
 * scored (correct or not), 1 when any run failed closed or errored.
 *
 * Importable without the vscode module.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateEpisode, generateSplit } from '../scenario';
import {
  FLEET_ORACLE_VERSION,
  SCENARIO_FAMILIES,
  SPLITS,
  type ScenarioFamilyId,
  type Split,
} from '../vocabulary';
import type { FleetEpisodeManifest } from '../manifest';
import { evidenceLayerFromHook } from '../diagnosticTools/evidenceSeam';
import { createEvidenceHook } from '../recovery/hook';
import type { RecoveryMode } from '../recovery/plan';
import { d0Driver } from './d0';
import { scriptedEvidenceAwareAgent } from './evidenceAware';
import { d6Driver } from './evidenceSwarm';
import { runArmEpisode, type ArmEpisodeResult } from './runner';
import { scriptedSingleAgent } from './scripted';
import type { ArmDriver } from './types';

export const ARM_RESULTS_SCHEMA = 'fleet-arm-results/v1' as const;
export const DEFAULT_CAMPAIGN_SEED = 20261227;

const REPO_ROOT = path.resolve(__dirname, '../../../../..');

export const BASELINE_DRIVERS: Readonly<Record<'D0' | 'D1' | 'D2', () => ArmDriver>> = {
  D0: d0Driver,
  D1: () => scriptedSingleAgent('D1'),
  D2: () => scriptedSingleAgent('D2'),
};
export type BaselineArm = keyof typeof BASELINE_DRIVERS;

/** Every arm this CLI runs without a live model. */
export const SCRIPTED_DRIVERS: Readonly<Record<BaselineArm | 'D5' | 'D6', () => ArmDriver>> = {
  ...BASELINE_DRIVERS,
  D5: () => scriptedEvidenceAwareAgent(),
  D6: () => d6Driver({ repoRoot: REPO_ROOT }),
};
export type ScriptedArm = keyof typeof SCRIPTED_DRIVERS;

const EVIDENCE_ARMS: readonly string[] = ['D5', 'D6'];

export interface ArmRunRecord {
  readonly episode_id: string;
  readonly family: ScenarioFamilyId;
  readonly arm: string;
  readonly model: string;
  /** Evidence-aware arms only: the recovery mode the evidence layer ran in. */
  readonly recovery?: RecoveryMode;
  readonly status: 'scored' | 'fail_closed' | 'error';
  readonly end_to_end_correct: boolean;
  readonly failed_predicates: readonly string[];
  readonly diagnosis_recall: number | null;
  readonly diagnosis_precision: number | null;
  readonly root_cause_accuracy: number | null;
  readonly evidence_validity: number | null;
  readonly diagnostic_calls: number;
  readonly model_requests: number;
  readonly model_tokens: number;
  readonly final_report_ms: number | null;
  readonly wall_ms: number;
  readonly error?: string;
}

export interface ArmSummary {
  readonly arm: string;
  readonly episodes: number;
  readonly end_to_end_correct: number;
  readonly by_family: Readonly<Record<string, { episodes: number; end_to_end_correct: number }>>;
  readonly median_final_report_ms: number | null;
  readonly diagnostic_calls: number;
  readonly model_requests: number;
  readonly model_tokens: number;
}

export interface ArmResults {
  readonly schema: typeof ARM_RESULTS_SCHEMA;
  readonly oracle_version: string;
  readonly campaign_seed: number;
  readonly split: Split;
  readonly environment: { readonly node: string; readonly platform: string };
  readonly runs: readonly ArmRunRecord[];
  readonly summary: readonly ArmSummary[];
}

export function familyOf(m: FleetEpisodeManifest): ScenarioFamilyId {
  const f = SCENARIO_FAMILIES.find((x) => x.slug === m.scenario_family);
  if (!f) throw new Error(`unknown scenario family ${m.scenario_family}`);
  return f.id;
}

function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function toRecord(
  manifest: FleetEpisodeManifest,
  r: ArmEpisodeResult,
  wall_ms: number,
  recovery?: RecoveryMode,
): ArmRunRecord {
  const m = r.verdict.metrics;
  return {
    episode_id: manifest.episode_id,
    family: familyOf(manifest),
    arm: r.arm,
    model: `${r.usage.model.tier}:${r.usage.model.id}`,
    ...(recovery ? { recovery } : {}),
    status: r.verdict.status,
    end_to_end_correct: r.end_to_end_correct,
    failed_predicates: [...r.verdict.fail_closed, ...r.verdict.predicates]
      .filter((p) => !p.pass)
      .map((p) => p.id),
    diagnosis_recall: m?.diagnosis_recall.value ?? null,
    diagnosis_precision: m?.diagnosis_precision.value ?? null,
    root_cause_accuracy: m?.root_cause_accuracy.value ?? null,
    evidence_validity: m?.evidence_validity.value ?? null,
    diagnostic_calls: r.usage.diagnostic_calls,
    model_requests: r.usage.model_requests,
    model_tokens: r.usage.input_tokens + r.usage.output_tokens,
    final_report_ms: r.report.submitted_ms,
    wall_ms,
  };
}

export function summarize(runs: readonly ArmRunRecord[]): ArmSummary[] {
  const arms = [...new Set(runs.map((r) => r.arm))];
  return arms.map((arm) => {
    const mine = runs.filter((r) => r.arm === arm);
    const by_family: Record<string, { episodes: number; end_to_end_correct: number }> = {};
    for (const r of mine) {
      const f = (by_family[r.family] ??= { episodes: 0, end_to_end_correct: 0 });
      f.episodes += 1;
      if (r.end_to_end_correct) f.end_to_end_correct += 1;
    }
    return {
      arm,
      episodes: mine.length,
      end_to_end_correct: mine.filter((r) => r.end_to_end_correct).length,
      by_family,
      median_final_report_ms: median(
        mine.flatMap((r) => (r.final_report_ms === null ? [] : [r.final_report_ms])),
      ),
      diagnostic_calls: mine.reduce((s, r) => s + r.diagnostic_calls, 0),
      model_requests: mine.reduce((s, r) => s + r.model_requests, 0),
      model_tokens: mine.reduce((s, r) => s + r.model_tokens, 0),
    };
  });
}

export interface RunArmsOptions {
  readonly arms: readonly ScriptedArm[];
  readonly manifests: readonly FleetEpisodeManifest[];
  /** Recovery mode for the evidence-aware arms (default selective; broad is the restart ablation). */
  readonly recovery?: RecoveryMode;
  readonly repoRoot?: string;
  readonly onRun?: (r: ArmRunRecord) => void;
}

export async function runArms(opts: RunArmsOptions): Promise<ArmRunRecord[]> {
  const out: ArmRunRecord[] = [];
  for (const manifest of opts.manifests)
    for (const arm of opts.arms) {
      const started = Date.now();
      const recovery = EVIDENCE_ARMS.includes(arm) ? (opts.recovery ?? 'selective') : undefined;
      let record: ArmRunRecord;
      try {
        const r = await runArmEpisode({
          manifest,
          driver: SCRIPTED_DRIVERS[arm](),
          repoRoot: opts.repoRoot ?? REPO_ROOT,
          ...(recovery
            ? { evidenceLayer: () => evidenceLayerFromHook(createEvidenceHook(recovery)) }
            : {}),
        });
        record = toRecord(manifest, r, Date.now() - started, recovery);
      } catch (err) {
        record = {
          episode_id: manifest.episode_id,
          family: familyOf(manifest),
          arm,
          model: '',
          ...(recovery ? { recovery } : {}),
          status: 'error',
          end_to_end_correct: false,
          failed_predicates: [],
          diagnosis_recall: null,
          diagnosis_precision: null,
          root_cause_accuracy: null,
          evidence_validity: null,
          diagnostic_calls: 0,
          model_requests: 0,
          model_tokens: 0,
          final_report_ms: null,
          wall_ms: Date.now() - started,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      out.push(record);
      opts.onRun?.(record);
    }
  return out;
}

export async function main(argv: readonly string[]): Promise<number> {
  const value = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const arms = (value('--arms') ?? 'D0,D1,D2').split(',').map((a) => a.trim());
  for (const a of arms)
    if (!(a in SCRIPTED_DRIVERS))
      throw new Error(`unknown arm ${a} (have ${Object.keys(SCRIPTED_DRIVERS).join(', ')})`);
  const recovery = (value('--recovery') ?? 'selective') as RecoveryMode;
  if (recovery !== 'selective' && recovery !== 'broad')
    throw new Error(`--recovery must be selective or broad`);
  const split = (value('--split') ?? 'development') as Split;
  if (!SPLITS.includes(split)) throw new Error(`unknown split ${split}`);
  if (split.startsWith('heldout'))
    throw new Error(`${split} is held out; this CLI does not run it`);
  const campaignSeed = Number(value('--campaign-seed') ?? DEFAULT_CAMPAIGN_SEED);
  const perFamily = value('--per-family');
  const episode = value('--episode');
  let manifests: FleetEpisodeManifest[];
  if (episode) {
    manifests = episode.split(',').map((ref) => {
      const [family, index] = ref.trim().split('/');
      return generateEpisode({
        split,
        family: family as ScenarioFamilyId,
        index: Number(index),
        campaignSeed,
      });
    });
  } else {
    manifests = generateSplit(split, {
      campaignSeed,
      ...(perFamily ? { perFamily: Number(perFamily) } : {}),
    });
  }

  const runs = await runArms({
    arms: arms as ScriptedArm[],
    manifests,
    recovery,
    onRun: (r) =>
      process.stdout.write(
        `${r.arm} ${r.episode_id} ${r.status} end_to_end_correct=${r.end_to_end_correct} calls=${r.diagnostic_calls} model_requests=${r.model_requests} ${r.wall_ms}ms${r.failed_predicates.length ? ` failed=${r.failed_predicates.join(',')}` : ''}${r.error ? ` error=${r.error}` : ''}\n`,
      ),
  });
  const results: ArmResults = {
    schema: ARM_RESULTS_SCHEMA,
    oracle_version: FLEET_ORACLE_VERSION,
    campaign_seed: campaignSeed,
    split,
    environment: { node: process.version, platform: `${os.platform()}-${os.arch()}` },
    runs,
    summary: summarize(runs),
  };
  for (const s of results.summary)
    process.stdout.write(
      `${s.arm}: ${s.end_to_end_correct}/${s.episodes} end-to-end correct; ${Object.entries(
        s.by_family,
      )
        .map(([f, v]) => `${f} ${v.end_to_end_correct}/${v.episodes}`)
        .join(', ')}\n`,
    );
  const out = value('--out');
  if (out) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify(results, null, 2)}\n`);
  }
  return runs.every((r) => r.status === 'scored') ? 0 : 1;
}

if (require.main === module)
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(2);
    },
  );
