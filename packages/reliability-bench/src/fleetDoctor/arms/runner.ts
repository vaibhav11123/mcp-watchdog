/**
 * Runs one arm on one episode and scores it (FD-09). The runner owns
 * everything the arms must share for a fair comparison: a fresh controller and
 * engine per episode, the phase barriers, the budget, the evidence layer for
 * D5/D6, and the oracle, which runs in its own process after the arm is done.
 *
 *   initial phase -> B0 -> B1 (mutation) -> final phase -> B2 -> score
 *
 * B2 is the declared evaluation point, so the final report is due before it.
 * The arm's report is the engine's: the last final submission, else the last
 * submission. A phase that throws or misses its deadline keeps what was
 * submitted; a final phase past its deadline ends in budget_stop.
 *
 * Importable without the vscode module.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EpisodeController } from '../controller';
import {
  DiagnosticEngine,
  EVIDENCE_LAYER_ARMS,
  backendFromController,
  evidenceLayerFromHook,
  type EvidenceLayer,
} from '../diagnosticTools';
import type { FleetReport } from '../finding';
import type { FleetEpisodeManifest } from '../manifest';
import type { OracleVerdict } from '../oracle/history';
import { runScorerProcess } from '../oracle/process';
import { createEvidenceHook } from '../recovery/hook';
import type { Arm } from '../vocabulary';
import { phaseTask } from './task';
import { startToolHost } from './toolHost';
import type {
  ArmBudget,
  ArmDriver,
  ArmEvent,
  ArmModel,
  ArmPhase,
  ArmToolHost,
  ModelUsage,
} from './types';

export const ARM_USAGE_SCHEMA = 'fleet-arm-usage/v1' as const;

export const ARM_RUN_FILES = {
  events: 'arm-events.jsonl',
  delegation: 'delegation.jsonl',
  usage: 'usage.json',
} as const;

export interface ArmEpisodeOptions {
  readonly manifest: FleetEpisodeManifest;
  readonly driver: ArmDriver;
  readonly repoRoot: string;
  readonly budget?: Partial<ArmBudget>;
  /** Per phase (default 180 s). */
  readonly phaseTimeoutMs?: number;
  /** How long a driver gets to wind down after its phase is aborted (default 5 s). */
  readonly abortGraceMs?: number;
  /** D5/D6 only; default: the selective evidence hook. */
  readonly evidenceLayer?: () => EvidenceLayer;
  /** Controller call timeout (default 5 s). */
  readonly callTimeoutMs?: number;
  /** Keep the episode directory (run files plus the verdict); default removed. */
  readonly keep?: boolean;
}

export type PhaseStatus = 'completed' | 'timeout' | 'budget_stop' | 'error';

export interface PhaseOutcome {
  readonly status: PhaseStatus;
  readonly started_ms: number;
  readonly ended_ms: number;
  readonly detail?: string;
}

export interface ArmUsage {
  readonly schema: typeof ARM_USAGE_SCHEMA;
  readonly arm: Arm;
  readonly model: ArmModel;
  readonly model_requests: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly by_agent: Readonly<
    Record<string, { requests: number; input_tokens: number; output_tokens: number }>
  >;
  /** All tool calls, all agents (the protocol's diagnostic_calls metric). */
  readonly diagnostic_calls: number;
  readonly diagnostic_calls_by_agent: Readonly<Record<string, number>>;
  /** Calls charged to the diagnostic-call cap (submissions are free). */
  readonly budget_charged_calls: number;
}

export interface ArmEpisodeResult {
  readonly arm: Arm;
  readonly label: string;
  readonly episode_id: string;
  readonly verdict: OracleVerdict;
  /** False when the run failed closed. */
  readonly end_to_end_correct: boolean;
  readonly report: FleetReport;
  readonly phases: Readonly<Record<ArmPhase, PhaseOutcome>>;
  readonly usage: ArmUsage;
  /** Episode directory when `keep` is set. */
  readonly runDir: string | null;
}

const DEFAULT_PHASE_TIMEOUT_MS = 180_000;
const DEFAULT_ABORT_GRACE_MS = 5_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());

export async function runArmEpisode(opts: ArmEpisodeOptions): Promise<ArmEpisodeResult> {
  const { manifest, driver } = opts;
  const budget: ArmBudget = {
    diagnostic_calls: opts.budget?.diagnostic_calls ?? null,
    model_tokens: opts.budget?.model_tokens ?? null,
  };
  const ctl = new EpisodeController({
    manifest,
    repoRoot: opts.repoRoot,
    callTimeoutMs: opts.callTimeoutMs ?? 5_000,
  });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-arm-work-'));
  const hidden = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-arm-score-'));
  const events: (ArmEvent & { readonly t_ms: number; readonly phase: ArmPhase })[] = [];
  const byAgent = new Map<
    string,
    { requests: number; input_tokens: number; output_tokens: number }
  >();
  let tokens = 0;
  let host: Awaited<ReturnType<typeof startToolHost>> | null = null;
  let phaseAbort: AbortController | null = null;
  let driverOpen = true;
  const closeDriver = async () => {
    if (!driverOpen) return;
    driverOpen = false;
    await driver.close?.();
  };

  try {
    await ctl.start();
    const layer = EVIDENCE_LAYER_ARMS.includes(driver.arm)
      ? (opts.evidenceLayer ?? (() => evidenceLayerFromHook(createEvidenceHook('selective'))))()
      : undefined;
    const engine = new DiagnosticEngine({
      backend: backendFromController(ctl),
      arm: driver.arm,
      callBudget: budget.diagnostic_calls,
      evidenceLayer: layer,
    });
    host = await startToolHost({
      engine,
      repoRoot: opts.repoRoot,
      configDir: path.join(work, 'diagnostic-server'),
    });
    const tools: ArmToolHost = {
      definitions: host.definitions,
      connect: host.connect,
      serverLaunch: host.serverLaunch,
    };

    const usage = (u: ModelUsage) => {
      const a = byAgent.get(u.agent_id) ?? { requests: 0, input_tokens: 0, output_tokens: 0 };
      a.requests += 1;
      a.input_tokens += u.input_tokens;
      a.output_tokens += u.output_tokens;
      byAgent.set(u.agent_id, a);
      tokens += u.input_tokens + u.output_tokens;
      if (budget.model_tokens !== null && tokens > budget.model_tokens) {
        engine.stop(`model-token budget of ${budget.model_tokens} spent`);
        phaseAbort?.abort();
      }
    };

    const runPhase = async (phase: ArmPhase): Promise<PhaseOutcome> => {
      const ac = new AbortController();
      phaseAbort = ac;
      const started_ms = ctl.elapsedMs();
      const timeoutMs = opts.phaseTimeoutMs ?? DEFAULT_PHASE_TIMEOUT_MS;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        ac.abort();
      }, timeoutMs);
      const aborted = new Promise<'aborted'>((resolve) =>
        ac.signal.addEventListener('abort', () => resolve('aborted'), { once: true }),
      );
      const run = driver
        .runPhase({
          arm: driver.arm,
          episode_id: manifest.episode_id,
          phase,
          task: phaseTask(driver.arm, phase),
          tools,
          budget,
          signal: ac.signal,
          workDir: work,
          nowMs: () => ctl.elapsedMs(),
          record: (e) => events.push({ ...e, t_ms: ctl.elapsedMs(), phase }),
          usage,
        })
        .then(
          () => ({ error: null }),
          (err: unknown) => ({ error: err instanceof Error ? err.message : String(err) }),
        );
      try {
        const first = await Promise.race([run, aborted]);
        if (first === 'aborted') {
          await Promise.race([run, sleep(opts.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS)]);
          if (timedOut && phase === 'final') engine.stop(`final-phase deadline of ${timeoutMs} ms`);
          return {
            status: timedOut ? 'timeout' : 'budget_stop',
            started_ms,
            ended_ms: ctl.elapsedMs(),
          };
        }
        const ended_ms = ctl.elapsedMs();
        if (first.error !== null)
          return { status: 'error', started_ms, ended_ms, detail: first.error };
        return { status: engine.budgetStopped ? 'budget_stop' : 'completed', started_ms, ended_ms };
      } finally {
        clearTimeout(timer);
        phaseAbort = null;
      }
    };

    const initial = await runPhase('initial');
    await ctl.barrier('B0');
    await ctl.barrier('B1');
    engine.setEvaluationContext({ stale_before_ms: ctl.elapsedMs() });
    const final = await runPhase('final');
    await ctl.barrier('B2');
    engine.drain();

    await closeDriver();
    await host.close();
    host = null;

    const callsByAgent: Record<string, number> = {};
    for (const c of engine.calls()) {
      const agent = c.agent_id ?? 'unattributed';
      callsByAgent[agent] = (callsByAgent[agent] ?? 0) + 1;
    }
    const totals = [...byAgent.values()].reduce(
      (s, a) => ({
        requests: s.requests + a.requests,
        input_tokens: s.input_tokens + a.input_tokens,
        output_tokens: s.output_tokens + a.output_tokens,
      }),
      { requests: 0, input_tokens: 0, output_tokens: 0 },
    );
    const usageRecord: ArmUsage = {
      schema: ARM_USAGE_SCHEMA,
      arm: driver.arm,
      model: driver.model,
      model_requests: totals.requests,
      input_tokens: totals.input_tokens,
      output_tokens: totals.output_tokens,
      by_agent: Object.fromEntries([...byAgent].sort(([a], [b]) => a.localeCompare(b))),
      diagnostic_calls: engine.calls().length,
      diagnostic_calls_by_agent: callsByAgent,
      budget_charged_calls: engine.diagnosticCallsUsed,
    };

    engine.writeRun(ctl.root);
    const jsonl = (rows: readonly unknown[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');
    fs.writeFileSync(path.join(ctl.root, ARM_RUN_FILES.events), jsonl(events));
    fs.writeFileSync(
      path.join(ctl.root, ARM_RUN_FILES.delegation),
      jsonl(events.filter((e) => e.kind === 'delegation')),
    );
    fs.writeFileSync(
      path.join(ctl.root, ARM_RUN_FILES.usage),
      `${JSON.stringify(usageRecord, null, 2)}\n`,
    );
    const report = engine.report();
    await ctl.close();

    const manifestPath = path.join(hidden, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const scored = runScorerProcess({ manifestPath, runDir: ctl.root });
    if (!scored.verdict)
      throw new Error(`oracle produced no verdict (exit ${scored.exitCode}): ${scored.stderr}`);
    return {
      arm: driver.arm,
      label: driver.label,
      episode_id: manifest.episode_id,
      verdict: scored.verdict,
      end_to_end_correct: scored.verdict.metrics?.end_to_end_correct === true,
      report,
      phases: { initial, final },
      usage: usageRecord,
      runDir: opts.keep ? ctl.root : null,
    };
  } finally {
    await closeDriver().catch(() => undefined);
    await host?.close().catch(() => undefined);
    await ctl.close().catch(() => undefined);
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(hidden, { recursive: true, force: true });
    if (!opts.keep) fs.rmSync(ctl.root, { recursive: true, force: true });
  }
}
