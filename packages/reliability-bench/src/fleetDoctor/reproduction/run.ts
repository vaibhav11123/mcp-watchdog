/**
 * Replays one generated episode from its seed and fingerprints the run
 * (FD-G02). The investigating agent is fixed: it submits an empty final report
 * after B2, so the verdict depends only on what the scenario did.
 *
 * Importable without the vscode module.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EpisodeController } from '../controller';
import { DiagnosticEngine, backendFromController } from '../diagnosticTools';
import type { FleetEpisodeManifest } from '../manifest';
import { runScorerProcess } from '../oracle/process';
import type { ScenarioFamilyId, Split } from '../vocabulary';
import { generateEpisode } from '../scenario';
import { runFingerprint, type RunFingerprint } from './fingerprint';

/** Development campaign seed the pinned reproduction set is generated from. */
export const REPRODUCTION_CAMPAIGN_SEED = 20261227;

export interface EpisodeRef {
  readonly split: Split;
  readonly family: ScenarioFamilyId;
  /** 0-based generator index. */
  readonly index: number;
}

/**
 * Development episodes that together cover every family (S1-S5), every fault
 * kind and every B1 change the development strata draw:
 * F1-F4 and F6 as initial faults, F5 as the S4 `roots_widen` drift, F7 as the
 * healthy controls (S1-06 is all controls), `catalog_add_tool` (restore and
 * notify), `roots_set` (widen and narrow) and `process_restart`, with F4 on
 * both pinned filesystem server versions. All run offline: F4 connections use
 * the pinned `fleet-filesystem-server-<version>` devDependencies.
 */
export const REPRODUCTION_SET: readonly EpisodeRef[] = (
  [
    ['S1', 0],
    ['S1', 3],
    ['S1', 5],
    ['S2', 0],
    ['S2', 1],
    ['S3', 0],
    ['S3', 3],
    ['S4', 0],
    ['S4', 1],
    ['S4', 7],
    ['S5', 0],
    ['S5', 1],
    ['S5', 3],
    ['S5', 4],
  ] as const
).map(([family, index]) => ({ split: 'development', family, index }));

export function manifestFor(
  ref: EpisodeRef,
  campaignSeed = REPRODUCTION_CAMPAIGN_SEED,
): FleetEpisodeManifest {
  return generateEpisode({ ...ref, campaignSeed });
}

export interface ReproductionRunOptions {
  readonly manifest: FleetEpisodeManifest;
  readonly repoRoot: string;
  /** Default true. `false` runs the wire tap without recording; the run is not scored. */
  readonly recordWire?: boolean;
  /** Keep the episode directory (default: removed). */
  readonly keep?: boolean;
  readonly callTimeoutMs?: number;
}

export interface ReproductionRun {
  readonly fingerprint: RunFingerprint;
  /** Present when `keep` is set. */
  readonly root: string | null;
}

export async function runReproduction(opts: ReproductionRunOptions): Promise<ReproductionRun> {
  const recordWire = opts.recordWire ?? true;
  const ctl = new EpisodeController({
    manifest: opts.manifest,
    repoRoot: opts.repoRoot,
    callTimeoutMs: opts.callTimeoutMs ?? 5_000,
    recordWire,
  });
  const hidden = fs.mkdtempSync(path.join(os.tmpdir(), 'fleet-repro-'));
  try {
    await ctl.start();
    await ctl.barrier('B0');
    await ctl.barrier('B1');
    await ctl.barrier('B2');
    const engine = new DiagnosticEngine({
      backend: backendFromController(ctl),
      arm: 'D0',
      callBudget: null,
    });
    const submitted = await engine.call('reproduction', 'submit_finding', {
      final: true,
      findings: [],
    });
    if (submitted.is_error) throw new Error('submit_finding was refused');
    engine.writeRun(ctl.root);
    await ctl.close();

    const fixtureEvents: Record<string, Record<string, unknown>[]> = {};
    for (const id of ctl.connectionIds()) fixtureEvents[id] = ctl.fixtureEvents(id);

    let verdict = null;
    if (recordWire) {
      const manifestPath = path.join(hidden, 'manifest.json');
      fs.writeFileSync(manifestPath, JSON.stringify(opts.manifest));
      const scored = runScorerProcess({
        manifestPath,
        runDir: ctl.root,
        outPath: path.join(hidden, 'verdict.json'),
      });
      if (!scored.verdict)
        throw new Error(`oracle produced no verdict (exit ${scored.exitCode}): ${scored.stderr}`);
      verdict = scored.verdict;
    }
    return {
      fingerprint: runFingerprint({
        manifest: opts.manifest,
        episodeRoot: ctl.root,
        events: ctl.history(),
        fixtureEvents,
        verdict,
      }),
      root: opts.keep ? ctl.root : null,
    };
  } finally {
    await ctl.close().catch(() => undefined);
    fs.rmSync(hidden, { recursive: true, force: true });
    if (!opts.keep) fs.rmSync(ctl.root, { recursive: true, force: true });
  }
}
