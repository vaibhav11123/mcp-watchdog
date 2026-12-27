/**
 * Phase task text. Every arm gets the same text; only the delegation
 * instruction differs by arm (protocol fairness: none / native subagents /
 * fixed partition). Importable without the vscode module.
 */

import type { Arm } from '../vocabulary';
import type { ArmPhase, DelegationMode } from './types';

export const ARM_DELEGATION: Readonly<Record<Arm, DelegationMode>> = {
  D0: 'none',
  D1: 'none',
  D2: 'none',
  D3: 'fixed_partition',
  D4: 'native_subagents',
  D5: 'none',
  D6: 'native_subagents',
};

const COMMON: Readonly<Record<ArmPhase, string>> = {
  initial: [
    'You are diagnosing a fleet of MCP connections. Use only the fleet-diagnostics tools.',
    'Find every connection that is not healthy and say what is wrong with it (claim_kind).',
    'Connections whose problems share one root cause belong to one root_cause_group; unrelated problems get separate groups.',
    'Every finding must cite the observations that support it.',
    'When your initial investigation is complete, submit your findings with submit_finding and final: false.',
    'Each tool result carries a budget block. When a budget is spent the diagnosis ends and your last submission stands.',
  ].join('\n'),
  final: [
    'The fleet may have changed since your initial findings.',
    'Establish the current state of every connection, then submit your complete final report with submit_finding and final: true.',
    'A finding about the current state must cite observations that still describe it; anything you could not establish stays Indeterminate.',
  ].join('\n'),
};

export interface DelegationContext {
  /** D3: the connections this worker owns. */
  readonly partition?: readonly string[];
}

export function delegationInstruction(mode: DelegationMode, ctx: DelegationContext = {}): string {
  switch (mode) {
    case 'none':
      return '';
    case 'native_subagents':
      return 'You may delegate parts of the investigation to subagents. You remain responsible for the final report.';
    case 'fixed_partition':
      return ctx.partition && ctx.partition.length > 0
        ? `Investigate only these connections: ${ctx.partition.join(', ')}. Another worker covers the rest.`
        : 'Investigate only the connections assigned to you. Other workers cover the rest.';
  }
}

export function phaseTask(arm: Arm, phase: ArmPhase, ctx: DelegationContext = {}): string {
  const delegation = delegationInstruction(ARM_DELEGATION[arm], ctx);
  return delegation ? `${COMMON[phase]}\n${delegation}` : COMMON[phase];
}
