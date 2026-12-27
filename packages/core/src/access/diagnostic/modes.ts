/**
 * The diagnostic's modes and the claims each can support (plan step
 * `ea-d1-watchdog-diagnostic`). Reports name their mode, and a claim is made
 * only in a mode listed for it. Enforcement is a separate capability with its
 * own synchronous point in the proxy or a host hook; it is not part of this
 * module, and monitoring is never described as enforcement.
 */

export type DiagnosticModeId = 'offline_diagnosis' | 'live_monitoring' | 'enforcement';

export interface DiagnosticMode {
  readonly id: DiagnosticModeId;
  readonly input: string;
  readonly opt_in: boolean;
  readonly implemented_in: string | null;
  readonly supports: readonly string[];
  readonly does_not_support: readonly string[];
}

export const DIAGNOSTIC_MODES: readonly DiagnosticMode[] = [
  {
    id: 'offline_diagnosis',
    input: 'recorded wire-tap logs plus the harness attribution and declared policy',
    opt_in: false,
    implemented_in: 'diagnostic/offline.ts',
    supports: [
      'this observation was made under boundary revision N',
      'this observation is outside the declared policy',
      'the boundary changed after this observation, at revision M',
      'unknown, with the reason, when a required evidence layer is missing',
      'not a file access, for a call that names no path to a tool that touches no file',
    ],
    does_not_support: ['when the observation was flagged during the session'],
  },
  {
    id: 'live_monitoring',
    input: 'records streamed by the recorder during an observable session',
    opt_in: true,
    implemented_in: 'diagnostic/live.ts',
    supports: ['flagged at time T, with latency from the recorded response'],
    does_not_support: [
      'the flag preceded downstream use (timestamp order only)',
      'the call was held or refused',
    ],
  },
  {
    id: 'enforcement',
    input: 'a synchronous point in the proxy or a host tool hook',
    opt_in: true,
    implemented_in: null,
    supports: ['flagged before the parent used it', 'the prohibited call was refused'],
    does_not_support: [],
  },
];

/** True when `mode` is implemented here and lists `claim` among what it supports. */
export function modeSupports(mode: DiagnosticModeId, claim: string): boolean {
  const m = DIAGNOSTIC_MODES.find((d) => d.id === mode);
  return m !== undefined && m.implemented_in !== null && m.supports.includes(claim);
}
