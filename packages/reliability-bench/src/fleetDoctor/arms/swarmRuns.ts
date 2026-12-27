/**
 * Run evidence for the swarm arms (FD-10): per-episode rows and per-arm
 * summaries for D3 (static workers) and D4 (native subagents), including
 * how many workers or children were investigating at the same time.
 *
 * Pure. Importable without the vscode module.
 */

import { maxOverlap } from '../../swarm/qualifyGemini';
import type { ArmPhase } from './types';

export const SWARM_ARMS_SCHEMA = 'mcp-watchdog/fleet-swarm-arms/v1';

export interface CallTiming {
  readonly agent_id: string;
  readonly t_request_ms: number;
  readonly t_response_ms: number;
}

export interface PhaseWindow {
  readonly started_ms: number;
  readonly ended_ms: number;
}

export interface AgentWindow {
  readonly agent: string;
  readonly phase: ArmPhase;
  readonly start_ms: number;
  readonly end_ms: number;
}

/** First request to last response of each member agent within each phase. */
export function agentWindows(
  calls: readonly CallTiming[],
  phases: Readonly<Record<ArmPhase, PhaseWindow>>,
  isMember: (agentId: string) => boolean,
): AgentWindow[] {
  const out = new Map<string, AgentWindow>();
  for (const c of calls) {
    if (!isMember(c.agent_id)) continue;
    const phase = (['initial', 'final'] as const).find(
      (p) => c.t_request_ms >= phases[p].started_ms && c.t_request_ms <= phases[p].ended_ms,
    );
    if (!phase) continue;
    const key = `${phase}/${c.agent_id}`;
    const w = out.get(key);
    out.set(key, {
      agent: c.agent_id,
      phase,
      start_ms: Math.min(w?.start_ms ?? Infinity, c.t_request_ms),
      end_ms: Math.max(w?.end_ms ?? -Infinity, c.t_response_ms),
    });
  }
  return [...out.values()];
}

/** The most member agents with overlapping activity windows, per phase. */
export function peakOverlappingAgents(
  windows: readonly AgentWindow[],
): Readonly<Record<ArmPhase, number>> {
  return {
    initial: maxOverlap(windows.filter((w) => w.phase === 'initial')),
    final: maxOverlap(windows.filter((w) => w.phase === 'final')),
  };
}

export interface SwarmArmRun {
  readonly episode_id: string;
  readonly arm: 'D3' | 'D4';
  readonly k: number;
  readonly end_to_end_correct: boolean;
  readonly diagnosis_recall: number | null;
  readonly diagnosis_precision: number | null;
  readonly root_cause_accuracy: number | null;
  readonly failed_predicates: readonly string[];
  readonly phase_status: Readonly<Record<ArmPhase, string>>;
  readonly diagnostic_calls: number;
  readonly model_requests: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  /** Agents that made diagnostic calls (workers or children, plus the parent/harness). */
  readonly agents: readonly string[];
  /**
   * Most member agents whose activity windows overlapped, per phase. Scripted
   * turns take milliseconds, so this is observational; the host's concurrency
   * is qualified separately with slow probes (swarm/qualifyGemini.ts).
   */
  readonly peak_overlapping_agents: Readonly<Record<ArmPhase, number>>;
  readonly delegation: {
    readonly assigned: number;
    readonly completed: number;
    readonly failed: number;
  };
  readonly wall_ms: number;
}

export interface SwarmArmSummary {
  readonly arm: 'D3' | 'D4';
  readonly k: number;
  readonly episodes: number;
  readonly end_to_end_correct: number;
  readonly max_overlapping_agents: number;
  readonly mean_diagnostic_calls: number;
  readonly mean_model_requests: number;
  readonly delegation_failures: number;
}

export function summarizeSwarmRuns(runs: readonly SwarmArmRun[]): SwarmArmSummary[] {
  const groups = new Map<string, SwarmArmRun[]>();
  for (const r of runs)
    groups.set(`${r.arm}/${r.k}`, [...(groups.get(`${r.arm}/${r.k}`) ?? []), r]);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  return [...groups.values()]
    .map((rs) => ({
      arm: rs[0]!.arm,
      k: rs[0]!.k,
      episodes: rs.length,
      end_to_end_correct: rs.filter((r) => r.end_to_end_correct).length,
      max_overlapping_agents: Math.max(
        ...rs.flatMap((r) => [r.peak_overlapping_agents.initial, r.peak_overlapping_agents.final]),
      ),
      mean_diagnostic_calls: Math.round(mean(rs.map((r) => r.diagnostic_calls)) * 10) / 10,
      mean_model_requests: Math.round(mean(rs.map((r) => r.model_requests)) * 10) / 10,
      delegation_failures: rs.reduce((n, r) => n + r.delegation.failed, 0),
    }))
    .sort((a, b) => a.arm.localeCompare(b.arm) || a.k - b.k);
}
