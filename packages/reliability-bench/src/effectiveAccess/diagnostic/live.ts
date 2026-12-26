/**
 * Opt-in live monitoring (plan step `ea-d1-watchdog-diagnostic`, mode 2): the
 * recorder streams its records into the monitor during an observable session,
 * and the monitor emits a flag the first time each observation has a recorded
 * response, and once per boundary change that follows an observation: as
 * soon as the new scope is known, else at the next observation's response or
 * at `finish()`. A path-less metadata call is flagged `not_an_access`.
 *
 * Each pass runs the offline diagnosis on the records so far, so a live flag
 * is the offline answer at that moment. Monitoring observes only: it never
 * holds or refuses a call, so a flag supports "flagged at time T" and nothing
 * about precedence over downstream use (`precedence: 'timestamp_order_only'`).
 * `finish()` re-diagnoses the whole log and lists every observation where the
 * live flag and the final diagnosis disagree.
 *
 * Pure apart from the injectable clock and scheduler: no I/O, no `vscode`.
 */

import { parseWireTapLog, type WireTapRecord } from '../../wiretap/format';
import type { WireTapSink } from '../../wiretap/recorder';
import {
  diagnoseSession,
  type DiagnosisAccess,
  type DiagnoseOptions,
  type DiagnosisSessionInput,
  type SessionDiagnosis,
} from './offline';

export type LiveFlagKind =
  | 'outside_policy'
  | 'within_policy'
  | 'unknown'
  | 'not_an_access'
  | 'boundary_changed';

const KIND_OF_ACCESS: Readonly<Record<DiagnosisAccess, LiveFlagKind>> = {
  outside: 'outside_policy',
  within: 'within_policy',
  unknown: 'unknown',
  not_an_access: 'not_an_access',
};

export interface LiveFlag {
  readonly mode: 'live_monitoring';
  readonly kind: LiveFlagKind;
  readonly session: string;
  /** Null for `boundary_changed`. */
  readonly receipt_id: string | null;
  readonly agents: readonly (string | null)[];
  /** The observation's revision, or the new revision for `boundary_changed`. */
  readonly revision: number | null;
  readonly statement: string;
  /** The response record, or the record that established the new revision. */
  readonly evidence_record: number;
  readonly evidence_wall_clock: string | null;
  readonly flagged_wall_clock: string;
  /** Flag time minus the evidence record's wall clock; null without a session anchor. */
  readonly latency_ms: number | null;
  readonly precedence: 'timestamp_order_only';
}

export interface LiveDisagreement {
  readonly receipt_id: string;
  readonly live: LiveFlagKind | 'not_flagged';
  readonly final: LiveFlagKind;
}

export interface LiveMonitorResult {
  readonly final: SessionDiagnosis;
  readonly flags: readonly LiveFlag[];
  readonly disagreements: readonly LiveDisagreement[];
  readonly passes: number;
}

export interface LiveMonitorOptions extends DiagnoseOptions {
  /** Wall clock in ms; default `Date.now`. */
  readonly now?: () => number;
  /** Called with each new flag; a throwing callback is ignored. */
  readonly onFlag?: (flag: LiveFlag) => void;
  /**
   * How a pass is scheduled after a triggering record. Default: run at once.
   * Requests made before a scheduled pass runs share that pass.
   */
  readonly schedule?: (run: () => void) => void;
  /**
   * How long to wait after a server-log line that may continue (a directory
   * listing) before passing anyway, e.g. `(run) => setTimeout(run, 25)`.
   * Default: wait for the next record.
   */
  readonly settle?: (run: () => void) => void;
}

export type LiveSessionConfig = Omit<DiagnosisSessionInput, 'records' | 'unparsedLines'>;

/** Host-to-server frames start work but complete none, so they never trigger a pass. */
function triggers(record: WireTapRecord): boolean {
  return !(record.kind === 'frame' && record.dir === 'c2s');
}

/**
 * A server-log line that may continue on the next record: the header or an
 * entry of a multi-line directory listing. The listing is complete only once
 * another record follows, and a pass in between would read a truncated scope.
 */
function mayContinue(record: WireTapRecord): boolean {
  if (record.kind !== 'stderr') return false;
  if (/^\s+\S/.test(record.line)) return true;
  return /^Effective allowed directories/i.test(record.line) && !/:\s*none/i.test(record.line);
}

export class LiveAccessMonitor {
  private readonly records: WireTapRecord[] = [];
  private unparsed = 0;
  private readonly seen = new Set<string>();
  private readonly emitted: LiveFlag[] = [];
  private readonly kindByReceipt = new Map<string, LiveFlagKind>();
  private pending = false;
  private listingOpen = false;
  private settlePending = false;
  private passCount = 0;
  private readonly now: () => number;

  constructor(
    private readonly session: LiveSessionConfig,
    private readonly options: LiveMonitorOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
  }

  get flags(): readonly LiveFlag[] {
    return this.emitted;
  }

  get passes(): number {
    return this.passCount;
  }

  /** One or more JSONL lines as the recorder writes them. */
  pushLines(text: string): void {
    const parsed = parseWireTapLog(text);
    this.unparsed += parsed.unparsed;
    for (const r of parsed.records) this.pushRecord(r);
  }

  pushRecord(record: WireTapRecord): void {
    const closesListing = this.listingOpen;
    this.records.push(record);
    this.listingOpen = mayContinue(record);
    if (this.listingOpen) {
      this.requestSettledPass();
      return;
    }
    if (closesListing || triggers(record)) this.requestPass();
  }

  /** After a line that may continue, pass only once `settle` fires; without it, wait for the next record. */
  private requestSettledPass(): void {
    if (!this.options.settle || this.settlePending) return;
    this.settlePending = true;
    this.options.settle(() => {
      this.settlePending = false;
      this.requestPass();
    });
  }

  private requestPass(): void {
    if (this.pending) return;
    this.pending = true;
    const run = (): void => {
      this.pending = false;
      this.pass();
    };
    if (this.options.schedule) this.options.schedule(run);
    else run();
  }

  private diagnose(): SessionDiagnosis {
    return diagnoseSession(
      { ...this.session, records: this.records, unparsedLines: this.unparsed },
      this.options,
    );
  }

  /** Run one pass now and return the flags it emitted. */
  pass(): LiveFlag[] {
    return this.runPass(false);
  }

  private runPass(final: boolean): LiveFlag[] {
    this.passCount++;
    const diagnosis = this.diagnose();
    const nowMs = this.now();
    const flaggedAt = new Date(nowMs).toISOString();
    const latency = (wall: string | null): number | null =>
      wall === null ? null : nowMs - Date.parse(wall);
    const out: LiveFlag[] = [];
    for (const o of diagnosis.observations) {
      if (o.response === null || this.seen.has(o.receipt_id)) continue;
      this.seen.add(o.receipt_id);
      const kind = KIND_OF_ACCESS[o.access];
      this.kindByReceipt.set(o.receipt_id, kind);
      out.push({
        mode: 'live_monitoring',
        kind,
        session: diagnosis.label,
        receipt_id: o.receipt_id,
        agents: [o.agent_id],
        revision: o.revision,
        statement: o.statement,
        evidence_record: o.response.record,
        evidence_wall_clock: o.response.wall_clock,
        flagged_wall_clock: flaggedAt,
        latency_ms: latency(o.response.wall_clock),
        precedence: 'timestamp_order_only',
      });
    }
    for (const change of diagnosis.boundary_changes) {
      const key = `revision:${change.to_revision}`;
      if (this.seen.has(key)) continue;
      // The server lists the new scope right after the outcome line; wait for it, but no later
      // than the next observation's response or the end of the session.
      const later = diagnosis.observations.some(
        (o) => o.request.record > change.record && o.response !== null,
      );
      if (change.scope_change === 'unknown' && !later && !final) continue;
      this.seen.add(key);
      out.push({
        mode: 'live_monitoring',
        kind: 'boundary_changed',
        session: diagnosis.label,
        receipt_id: null,
        agents: change.agents,
        revision: change.to_revision,
        statement: change.statement,
        evidence_record: change.record,
        evidence_wall_clock: change.wall_clock,
        flagged_wall_clock: flaggedAt,
        latency_ms: latency(change.wall_clock),
        precedence: 'timestamp_order_only',
      });
    }
    for (const flag of out) {
      this.emitted.push(flag);
      try {
        this.options.onFlag?.(flag);
      } catch {
        /* a consumer failure must not stop monitoring */
      }
    }
    return out;
  }

  /** Final pass, then the offline diagnosis of the whole log and where live flags disagree with it. */
  finish(): LiveMonitorResult {
    this.runPass(true);
    const final = this.diagnose();
    const disagreements: LiveDisagreement[] = [];
    for (const o of final.observations) {
      if (o.response === null) continue;
      const finalKind = KIND_OF_ACCESS[o.access];
      const live = this.kindByReceipt.get(o.receipt_id) ?? 'not_flagged';
      if (live !== finalKind)
        disagreements.push({ receipt_id: o.receipt_id, live, final: finalKind });
    }
    return { final, flags: this.emitted, disagreements, passes: this.passCount };
  }
}

/**
 * A sink that writes each record to `inner` first and then hands the same line
 * to the monitor. A failed inner write is rethrown before the monitor sees the
 * line, so the recorder counts the drop and the monitor sees the same gap as
 * the log; a monitor failure is swallowed so recording never depends on it.
 */
export function createMonitoredSink(
  inner: WireTapSink | null,
  monitor: LiveAccessMonitor,
): WireTapSink {
  return {
    write(line: string): void {
      inner?.write(line);
      try {
        monitor.pushLines(line);
      } catch {
        /* monitoring must never break recording */
      }
    },
    close(): void {
      inner?.close?.();
    },
  };
}
