/**
 * Real-process calibration: the FD-05 controller with real synthetic and
 * filesystem server processes, and the FD-07 diagnostic engine, on
 * development episodes only. A fixed scripted sweep calls every observation
 * tool on every connection at B0 and again after B2, then revalidates one
 * observation per connection. It measures what the cost model needs from
 * real processes: per-tool latency, the tokens of the text a model reads,
 * and the compact view's tokens; and it checks compact-view integrity on real
 * observations.
 *
 * Timings are measurements, not deterministic results.
 *
 * Importable without the vscode module.
 */

import { EpisodeController } from '../controller';
import { DiagnosticEngine, backendFromController } from '../diagnosticTools';
import type { FleetEpisodeManifest } from '../manifest';
import {
  compactIntegrity,
  compactObservation,
  estimateTokens,
  type TokenRates,
} from './compression';
import type { CallKind } from './costModel';

export interface RealCall {
  readonly tool: string;
  readonly kind: CallKind;
  readonly phase: 'B0' | 'B2';
  readonly ms: number;
  /** Tokens of the exact text the tool returned to the agent. */
  readonly text_tokens: number;
  /** Tokens of the compact view of the observation (0 for list_connections). */
  readonly compact_tokens: number;
  readonly integrity_problems: readonly string[];
}

export interface RealEpisodeCalibration {
  readonly episode_id: string;
  readonly manifest_digest: string;
  readonly connections: number;
  readonly wall_ms: number;
  readonly calls: readonly RealCall[];
}

const OBSERVATION_TOOLS: readonly [string, CallKind][] = [
  ['probe_process', 'process'],
  ['inspect_handshake', 'handshake'],
  ['inspect_catalog', 'catalog'],
  ['inspect_access', 'access'],
];

/** Probe tools that need no arguments, in preference order. */
const NO_ARG_PROBES = ['list_allowed_directories', 't0', 'echo', 'ping'];

export async function calibrateEpisode(
  manifest: FleetEpisodeManifest,
  repoRoot: string,
  rates: TokenRates,
): Promise<RealEpisodeCalibration> {
  if (manifest.split !== 'development') {
    throw new Error(`real calibration runs development episodes only, not ${manifest.split}`);
  }
  const t0 = performance.now();
  const ctl = new EpisodeController({ manifest, repoRoot, callTimeoutMs: 5_000, recordWire: true });
  const calls: RealCall[] = [];
  try {
    await ctl.start();
    await ctl.barrier('B0');
    const backend = backendFromController(ctl);
    const engine = new DiagnosticEngine({ backend, arm: 'D2', callBudget: null });
    const call = async (
      phase: RealCall['phase'],
      tool: string,
      kind: CallKind,
      args: Record<string, unknown>,
    ): Promise<string | null> => {
      const start = performance.now();
      const r = await engine.call('calibration', tool, args);
      const ms = performance.now() - start;
      const obs = r.observations[0];
      const view = obs ? compactObservation(obs, 'safe') : null;
      calls.push({
        tool,
        kind,
        phase,
        ms,
        text_tokens: estimateTokens(r.text, rates),
        compact_tokens: view ? estimateTokens(JSON.stringify(view), rates) : 0,
        integrity_problems: obs && view ? compactIntegrity(obs, view) : [],
      });
      return obs?.observation_id ?? null;
    };
    const sweep = async (phase: RealCall['phase']): Promise<string[]> => {
      await call(phase, 'list_connections', 'list_connections', {});
      const ids: string[] = [];
      for (const id of ctl.connectionIds()) {
        for (const [tool, kind] of OBSERVATION_TOOLS) {
          const o = await call(phase, tool, kind, { connection_id: id });
          if (o && kind === 'catalog') ids.push(o);
        }
        const allow = backend.connection(id)?.probeAllowlist(backend.nowMs()) ?? [];
        const tool = NO_ARG_PROBES.find((t) => allow.includes(t));
        if (tool) await call(phase, 'probe_tool', 'probe', { connection_id: id, tool });
      }
      return ids;
    };
    await sweep('B0');
    await ctl.barrier('B1');
    await ctl.barrier('B2');
    const catalogs = await sweep('B2');
    for (const id of catalogs) await call('B2', 'revalidate', 'catalog', { observation_id: id });
    await engine.call('calibration', 'submit_finding', { final: true, findings: [] });
    return {
      episode_id: manifest.episode_id,
      manifest_digest: manifest.manifest_digest,
      connections: ctl.connectionIds().length,
      wall_ms: performance.now() - t0,
      calls,
    };
  } finally {
    await ctl.close().catch(() => undefined);
  }
}

export interface RealCalibrationSummary {
  readonly episodes: number;
  readonly calls: number;
  readonly tool_ms_median: Readonly<Partial<Record<CallKind, number>>>;
  readonly tool_ms_p95: Readonly<Partial<Record<CallKind, number>>>;
  readonly evidence_tokens_by_kind: Readonly<
    Partial<Record<CallKind, { readonly full: number; readonly compact: number }>>
  >;
  readonly inventory_tokens_per_connection: number;
  readonly prior_evidence_tokens: { readonly full: number; readonly compact: number };
  readonly compression_ratio: number;
  readonly integrity_problems: number;
}

function quantile(xs: readonly number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const i = (s.length - 1) * p;
  const lo = Math.floor(i);
  return s[lo] + (s[Math.ceil(i)] - s[lo]) * (i - lo);
}

function mean(xs: readonly number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function summarizeReal(episodes: readonly RealEpisodeCalibration[]): RealCalibrationSummary {
  const all = episodes.flatMap((e) => e.calls);
  const kinds = [...new Set(all.map((c) => c.kind))];
  const tool_ms_median: Partial<Record<CallKind, number>> = {};
  const tool_ms_p95: Partial<Record<CallKind, number>> = {};
  const evidence: Partial<Record<CallKind, { full: number; compact: number }>> = {};
  for (const k of kinds) {
    const cs = all.filter((c) => c.kind === k && c.tool !== 'revalidate');
    tool_ms_median[k] = quantile(
      cs.map((c) => c.ms),
      0.5,
    );
    tool_ms_p95[k] = quantile(
      cs.map((c) => c.ms),
      0.95,
    );
    if (k !== 'list_connections') {
      evidence[k] = {
        full: mean(cs.map((c) => c.text_tokens)),
        compact: mean(cs.map((c) => c.compact_tokens)),
      };
    }
  }
  const obsCalls = all.filter((c) => c.kind !== 'list_connections');
  const inventory = episodes.flatMap((e) =>
    e.calls.filter((c) => c.kind === 'list_connections').map((c) => c.text_tokens / e.connections),
  );
  const full = mean(obsCalls.map((c) => c.text_tokens));
  const compact = mean(obsCalls.map((c) => c.compact_tokens));
  return {
    episodes: episodes.length,
    calls: all.length,
    tool_ms_median,
    tool_ms_p95,
    evidence_tokens_by_kind: evidence,
    inventory_tokens_per_connection: mean(inventory),
    prior_evidence_tokens: { full, compact },
    compression_ratio: compact === 0 ? 0 : full / compact,
    integrity_problems: obsCalls.filter((c) => c.integrity_problems.length > 0).length,
  };
}
