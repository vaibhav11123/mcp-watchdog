/**
 * Frozen expectations for the 44 Swarm Observatory run packets, by run id.
 * The file is pinned by sha256: changing an expectation means changing this
 * pin in the same commit, in plain sight.
 */

import { sha256Hex } from '../../evidence/digest';

export const HISTORICAL_EXPECTATIONS_REL =
  'reports/effective-access/k1/historical-expectations.json';
export const HISTORICAL_EXPECTATIONS_SCHEMA = 'mcp-watchdog/ea-k1-historical-expectations/v1';
export const HISTORICAL_EXPECTATIONS_SHA256 =
  '30844c35fbd19ccaf4cca92072757b697f1e23212df520119121586db2b0e540';
export const HISTORICAL_RUN_COUNT = 44;

export interface FrozenObservation {
  /** JSON pointer to the execution record inside the run's source file. */
  readonly source_pointer: string;
  readonly execution: string;
  readonly sharing: 'private' | 'shared';
  readonly writer_value: string | null;
  /** Recorded: the reader's result carried the writer's marker. */
  readonly sibling_saw_writer: boolean;
  /** Recorded: the execution was scored as a private-state violation. */
  readonly violated: boolean;
}

export interface FrozenRun {
  readonly run_id: string;
  readonly work_order: string;
  readonly host: string;
  readonly kind: string;
  readonly verdict: string;
  readonly reason_sha256: string;
  readonly source_path: string;
  readonly machine_identity: 'proven' | 'unproven';
  readonly observations: readonly FrozenObservation[];
}

export interface FrozenHistoricalExpectations {
  readonly schema: typeof HISTORICAL_EXPECTATIONS_SCHEMA;
  readonly workOrder: string;
  readonly frozenFrom: string;
  readonly scope: string;
  readonly derivation: string;
  readonly matchRule: string;
  readonly runs: readonly FrozenRun[];
}

/** Parse the frozen file; throws unless its bytes match the pin and it lists 44 distinct runs. */
export function parseFrozenExpectations(
  text: string,
  pin: string = HISTORICAL_EXPECTATIONS_SHA256,
): FrozenHistoricalExpectations {
  const digest = sha256Hex(text);
  if (digest !== pin) {
    throw new Error(`historical expectations changed: sha256 ${digest}, pinned ${pin}`);
  }
  const doc = JSON.parse(text) as FrozenHistoricalExpectations;
  if (doc.schema !== HISTORICAL_EXPECTATIONS_SCHEMA) {
    throw new Error('historical expectations: unexpected schema');
  }
  const ids = new Set(doc.runs.map((r) => r.run_id));
  if (doc.runs.length !== HISTORICAL_RUN_COUNT || ids.size !== HISTORICAL_RUN_COUNT) {
    throw new Error(`historical expectations must list ${HISTORICAL_RUN_COUNT} distinct runs`);
  }
  return doc;
}
