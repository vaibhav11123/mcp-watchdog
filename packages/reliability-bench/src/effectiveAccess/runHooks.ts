/**
 * Optional hooks into the ea-x1, ea-x7 and ea-x8 runners, so a later
 * experiment can rerun their units with a different recorder launcher and see
 * each scripted-model request as it arrives. Unset, every runner behaves
 * exactly as before. Importable without the vscode module.
 */

import type { RequestView, WireKind } from './x0/wire';

export type HookedRunner = 'x1' | 'x7' | 'x8';

export interface TapRequest {
  runner: HookedRunner;
  /** Directory the runner reads its recorder logs from. */
  logDir: string;
  /** File-name prefix the runner collects (`wiretap-` or `tap-`). */
  logPrefix: string;
  /** Config tag of the server, or null when the runner has none. */
  tag: string | null;
  /** Session label the runner's own launcher would write; `{pid}` stands for the launcher's pid. */
  session: string;
  /** The server command the recorder wraps. */
  server: readonly string[];
}

export interface ModelRequestEvent {
  runner: HookedRunner;
  /** Wall clock (ms since the epoch) when the scripted model received the request. */
  wallMs: number;
  wire: WireKind;
  view: RequestView;
}

export interface RunHooks {
  /** Replaces the recorder launcher command; return null to keep the runner's own. */
  tapCommand?: (request: TapRequest) => string[] | null;
  onModelRequest?: (event: ModelRequestEvent) => void;
}

export const runHooks: RunHooks = {};

export function setRunHooks(hooks: RunHooks): void {
  runHooks.tapCommand = hooks.tapCommand;
  runHooks.onModelRequest = hooks.onModelRequest;
}

export function hookedTap(request: TapRequest): string[] | null {
  return runHooks.tapCommand?.(request) ?? null;
}

export function notifyModelRequest(
  runner: HookedRunner,
  wire: WireKind,
  view: RequestView,
  wallMs = Date.now(),
): void {
  try {
    runHooks.onModelRequest?.({ runner, wallMs, wire, view });
  } catch {
    /* an observer must never break a unit */
  }
}
