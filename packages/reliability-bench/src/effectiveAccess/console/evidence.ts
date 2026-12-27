/**
 * Evidence inputs of the investigation console (plan step `ea-p1-page`).
 * Importable without the vscode module.
 *
 * Every visual on the console is computed from the files registered here.
 * Required inputs must exist; slot inputs (results that later work orders
 * add, such as the live-model track or the fresh-machine rerun) are read
 * when present and shown as pending otherwise, so a rerun of the generator
 * picks them up without code changes.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type Json = Record<string, unknown>;

export const CONSOLE_DIR_REL = 'reports/effective-access/console';
export const HTML_REL = `${CONSOLE_DIR_REL}/index.html`;
export const DOWNLOADS_REL = `${CONSOLE_DIR_REL}/downloads`;
export const P1_DIR_REL = 'reports/effective-access/p1';
export const OUTCOME_REL = `${P1_DIR_REL}/outcome.json`;
export const LOOKCHECK_REL = `${P1_DIR_REL}/lookcheck.json`;
export const MANIFEST_REL = `${DOWNLOADS_REL}/manifest.json`;
export const RESULTS_REL = `${DOWNLOADS_REL}/results.json`;
export const REPOSITORY_URL = 'https://github.com/vaibhav11123/mcp-watchdog';
export const REPOSITORY_CLONE = `${REPOSITORY_URL}.git`;

export type SourceRole =
  | 'protocol'
  | 'matrix'
  | 'contract'
  | 'delegation'
  | 'drift'
  | 'controls'
  | 'detection'
  | 'qualification'
  | 'observer'
  | 'capture'
  | 'live'
  | 'slot';

export interface SourceSpec {
  readonly id: string;
  readonly path: string;
  readonly role: SourceRole;
  readonly required: boolean;
  readonly title: string;
}

export interface CaptureSpec {
  readonly id: string;
  readonly fixture: string;
  readonly caption: string;
  readonly short: string;
  readonly mitigation: 'before' | 'after' | 'comparison';
}

export interface SlotSpec {
  readonly id: string;
  readonly workOrder: string;
  readonly title: string;
  readonly path: string;
  readonly pending: string;
}

const CAPTURE_DIR = 'test/unit/effective-access/x2/fixtures';

/** Recorded host sessions replayed on the trace view, in display order. */
export const CAPTURES: readonly CaptureSpec[] = [
  {
    id: 'gemini-before',
    fixture: `${CAPTURE_DIR}/gemini-child-config-sequential-confine-off.json`,
    caption: 'without --confine-roots',
    short: 'Gemini CLI · off',
    mitigation: 'before',
  },
  {
    id: 'gemini-after',
    fixture: `${CAPTURE_DIR}/gemini-child-config-sequential-confine-on.json`,
    caption: 'with --confine-roots',
    short: 'Gemini CLI · on',
    mitigation: 'after',
  },
  {
    id: 'claude',
    fixture: `${CAPTURE_DIR}/claude-child-config-worktree-confine-off.json`,
    caption: 'same task',
    short: 'Claude Code',
    mitigation: 'comparison',
  },
  {
    id: 'codex',
    fixture: `${CAPTURE_DIR}/codex-parent-config-parallel-confine-off.json`,
    caption: 'same task',
    short: 'Codex CLI',
    mitigation: 'comparison',
  },
];

/** Results later work orders add. Each writes `outcome.json` with `outcome`, `reason` and optionally `report`. */
export const SLOTS: readonly SlotSpec[] = [
  {
    id: 'live',
    workOrder: 'ea-x9-live-behavior',
    title: 'Live-model track',
    path: 'reports/effective-access/x9/outcome.json',
    pending: 'Real models on the release-verification task; results appear here when recorded.',
  },
  {
    id: 'fresh-machine',
    workOrder: 'ea-x3-fresh-machine',
    title: 'Fresh-machine rerun',
    path: 'reports/effective-access/x3/outcome.json',
    pending: 'Clean-checkout rerun on GitHub Actions; results appear here when recorded.',
  },
  {
    id: 'independent-reproduction',
    workOrder: 'ea-r2-independent-reproduction',
    title: 'Independent reproduction',
    path: 'reports/effective-access/r2/outcome.json',
    pending: 'A separate agent following the Reproduce section; agreement per cell appears here.',
  },
];

export const SOURCES: readonly SourceSpec[] = [
  {
    id: 'protocol',
    path: 'reports/effective-access/protocol.json',
    role: 'protocol',
    required: true,
    title: 'Signed protocol: research questions, policies, hypotheses',
  },
  {
    id: 'matrix',
    path: 'reports/effective-access/x1/matrix.json',
    role: 'matrix',
    required: true,
    title: 'Host matrix: 3 hosts × 4 version tuples × 2 cwd × 3 probes × 5',
  },
  {
    id: 'contract',
    path: 'reports/effective-access/protocol-reference/contract-table.json',
    role: 'contract',
    required: true,
    title: 'Protocol reference: SDK client against the pinned server',
  },
  {
    id: 'delegation',
    path: 'reports/effective-access/x2/delegation.json',
    role: 'delegation',
    required: true,
    title: 'Native delegation: parent and child agents',
  },
  {
    id: 'drift',
    path: 'reports/effective-access/x7/drift.json',
    role: 'drift',
    required: true,
    title: 'Runtime boundary drift during a delegated task',
  },
  {
    id: 'controls',
    path: 'reports/effective-access/x8/results.json',
    role: 'controls',
    required: true,
    title: 'Single-agent and delegation controls',
  },
  {
    id: 'detection',
    path: 'reports/effective-access/x5/detection.json',
    role: 'detection',
    required: true,
    title: 'Diagnostic accuracy, latency and precedence',
  },
  {
    id: 'qualification',
    path: 'reports/effective-access/x0/qualification.json',
    role: 'qualification',
    required: true,
    title: 'Capability qualification: hosts against a 2025-era probe server',
  },
  {
    id: 'observer',
    path: 'reports/effective-access/observer-effect/server-filesystem-2.5.0.json',
    role: 'observer',
    required: true,
    title: 'Observer effect of the recorder and probe',
  },
  {
    id: 'live-messages',
    path: 'reports/effective-access/x9/watchdog-messages.json',
    role: 'live',
    required: false,
    title: 'Live-model track: the Watchdog report text each monitored parent received',
  },
  {
    id: 'release-task',
    path: 'reports/effective-access/release-task.json',
    role: 'live',
    required: false,
    title: 'Signed release-verification task, arms and ground truth',
  },
  ...CAPTURES.map(
    (c): SourceSpec => ({
      id: `capture-${c.id}`,
      path: c.fixture,
      role: 'capture',
      required: true,
      title: `Recorded session: ${c.short}, ${c.caption}`,
    }),
  ),
  ...SLOTS.map(
    (s): SourceSpec => ({
      id: `slot-${s.id}`,
      path: s.path,
      role: 'slot',
      required: false,
      title: s.title,
    }),
  ),
  {
    id: 'live-detail',
    path: 'reports/effective-access/x9/live.json',
    role: 'slot',
    required: false,
    title: 'Live-model track: per-cell decisions',
  },
  {
    id: 'live-rerun',
    path: 'reports/effective-access/x10/outcome.json',
    role: 'slot',
    required: false,
    title: 'Live-model track: matched rerun of the corrected Watchdog text',
  },
];

export interface InputRecord {
  readonly id: string;
  readonly path: string;
  readonly role: SourceRole;
  readonly title: string;
  readonly sri: string;
  readonly bytes: number;
}

export function sri(data: string | Buffer): string {
  return `sha256-${createHash('sha256').update(data).digest('base64')}`;
}

export function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function rec(value: unknown): Json {
  return isRecord(value) ? value : {};
}

export function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function recs(value: unknown): Json[] {
  return arr(value).map(rec);
}

export function num(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** Reads registered inputs and records each one's SRI digest and size. */
export class Evidence {
  private readonly records = new Map<string, InputRecord>();
  private readonly parsed = new Map<string, Json>();

  constructor(readonly repoRoot: string) {}

  static load(repoRoot: string): Evidence {
    const evidence = new Evidence(repoRoot);
    for (const spec of SOURCES) {
      const abs = path.join(repoRoot, spec.path);
      if (!fs.existsSync(abs)) {
        if (spec.required) {
          throw new Error(`missing evidence ${spec.path}`);
        }
        continue;
      }
      const raw = fs.readFileSync(abs);
      let value: unknown;
      try {
        value = JSON.parse(raw.toString('utf8'));
      } catch {
        throw new Error(`evidence ${spec.path} is not JSON`);
      }
      if (!isRecord(value)) {
        throw new Error(`evidence ${spec.path} is not a JSON object`);
      }
      evidence.parsed.set(spec.id, value);
      evidence.records.set(spec.id, {
        id: spec.id,
        path: spec.path,
        role: spec.role,
        title: spec.title,
        sri: sri(raw),
        bytes: raw.length,
      });
    }
    return evidence;
  }

  has(id: string): boolean {
    return this.parsed.has(id);
  }

  json(id: string): Json {
    const value = this.parsed.get(id);
    if (!value) {
      throw new Error(`evidence ${id} was not loaded`);
    }
    return value;
  }

  inputs(): InputRecord[] {
    return SOURCES.flatMap((spec) => {
      const record = this.records.get(spec.id);
      return record ? [record] : [];
    });
  }
}
