/**
 * Magma-style swarm history checker. Importable without the vscode module.
 * Detect fires only after reach and trigger are both true.
 */

import {
  scoreCatalogConsistency,
  scoreFailureContainment,
  scoreLifecycleOwnership,
  type ContainmentObservation,
  type LifecycleObservation,
} from './oracles';

export type HistoryFault = 'stale_catalog' | 'leaked_process' | 'sibling_blast';

export interface HistoryEvent {
  type: 'reach' | 'trigger' | 'observe';
  name?: string;
  listedTools?: string[];
  exposedTools?: string[];
  terminatedWorkerId?: string;
  owned?: LifecycleObservation['owned'];
  faultOwnerId?: string;
  siblings?: ContainmentObservation['siblings'];
  controlSiblings?: ContainmentObservation['controlSiblings'];
}

export interface HistoryCheckResult {
  reach: boolean;
  trigger: boolean;
  detect: boolean;
  invariant: string | null;
}

export function checkContractHistory(input: {
  fault: HistoryFault;
  events: HistoryEvent[];
}): HistoryCheckResult {
  const reach = input.events.some((event) => event.type === 'reach');
  const trigger = input.events.some((event) => event.type === 'trigger');
  const observe = [...input.events].reverse().find((event) => event.type === 'observe');
  let oracleFailed = false;
  let invariant: string | null = null;

  if (observe !== undefined) {
    if (input.fault === 'stale_catalog') {
      const scored = scoreCatalogConsistency({
        listedTools: observe.listedTools ?? [],
        exposedTools: observe.exposedTools ?? [],
      });
      oracleFailed = scored.verdict === 'FAIL';
      invariant = scored.invariant;
    } else if (input.fault === 'leaked_process') {
      const scored = scoreLifecycleOwnership({
        terminatedWorkerId: observe.terminatedWorkerId ?? '',
        owned: observe.owned ?? [],
      });
      oracleFailed = scored.verdict === 'FAIL';
      invariant = scored.invariant;
    } else {
      const scored = scoreFailureContainment({
        faultOwnerId: observe.faultOwnerId ?? '',
        siblings: observe.siblings ?? [],
        controlSiblings: observe.controlSiblings ?? [],
      });
      oracleFailed = scored.verdict === 'FAIL';
      invariant = scored.invariant;
    }
  }

  const detect = reach && trigger && oracleFailed;
  return {
    reach,
    trigger,
    detect,
    invariant: detect ? invariant : null,
  };
}
