/**
 * The arm interface (FD-09): what every protocol arm, D0 through D6, plugs
 * into. An arm is a driver that investigates one episode in two phases through
 * the common diagnostic tools; the runner owns the episode, the barriers, the
 * budget and the scoring.
 *
 * A driver reaches the tools one of two ways, both through the same stdio
 * diagnostic server a host CLI launches: `tools.connect(agentId)` for an MCP
 * session the driver runs itself (D0, harness agent loops, D3 workers), or
 * `tools.serverLaunch(agentId)` to put the server in a host CLI's MCP config
 * (D4/D6 native subagents, live single agents).
 *
 * Importable without the vscode module.
 */

import type { ToolDefinition } from '../diagnosticTools/tools';
import type { Arm } from '../vocabulary';

/** `none`: no model (D0). `scripted`: a deterministic stand-in model. `live`: a pinned provider model. */
export type ModelTier = 'none' | 'scripted' | 'live';

export interface ArmModel {
  readonly tier: ModelTier;
  /** Model or policy id, e.g. a scripted policy name or a pinned provider model; `none` for D0. */
  readonly id: string;
}

export type ArmPhase = 'initial' | 'final';

/** How an arm is allowed to split work (the protocol's arm-specific delegation instruction). */
export type DelegationMode = 'none' | 'fixed_partition' | 'native_subagents';

export interface ToolCallOutput {
  readonly text: string;
  readonly is_error: boolean;
}

/** One agent's MCP session with the diagnostic server. Calls may run concurrently. */
export interface ArmToolSession {
  readonly agent_id: string;
  call(name: string, args: Record<string, unknown>): Promise<ToolCallOutput>;
  close(): Promise<void>;
}

/** How to launch the stdio diagnostic server for one agent; no secret values (the token is in a file). */
export interface StdioServerLaunch {
  readonly command: string;
  readonly args: readonly string[];
  /** Only the config-path variable; merge into the host's own child environment. */
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
}

export interface ArmToolHost {
  readonly definitions: readonly ToolDefinition[];
  /** Open an MCP session as `agentId` (each agent id is attributed separately in the call log). */
  connect(agentId: string): Promise<ArmToolSession>;
  /** Launch spec for a host CLI's MCP server config, as `agentId`. */
  serverLaunch(agentId: string): StdioServerLaunch;
}

export interface ModelUsage {
  readonly agent_id: string;
  readonly input_tokens: number;
  readonly output_tokens: number;
}

/** Arm-side events the runner writes to the run directory (`arm-events.jsonl`). */
export type ArmEvent =
  | {
      readonly kind: 'model_turn';
      readonly agent_id: string;
      readonly turn: number;
      readonly tool_calls: number;
      /** Calls the arm executed this turn (D1 executes at most one). */
      readonly executed: number;
    }
  | {
      readonly kind: 'delegation';
      readonly agent_id: string;
      readonly action: 'spawn' | 'assign' | 'complete' | 'fail' | 'merge';
      readonly child_id?: string;
      readonly connection_ids?: readonly string[];
      readonly detail?: string;
    }
  | { readonly kind: 'note'; readonly agent_id: string; readonly detail: string };

export interface ArmBudget {
  /** Diagnostic-call cap for the episode, all agents; null = uncapped. */
  readonly diagnostic_calls: number | null;
  /** Model-token cap (prompt + output, all agents); null = uncapped. */
  readonly model_tokens: number | null;
}

export interface ArmPhaseContext {
  readonly arm: Arm;
  readonly episode_id: string;
  readonly phase: ArmPhase;
  /** The common task text plus this arm's delegation instruction. */
  readonly task: string;
  readonly tools: ArmToolHost;
  readonly budget: ArmBudget;
  /** Aborted at the phase deadline or when a budget is spent. */
  readonly signal: AbortSignal;
  /** Scratch directory for this arm (host CLI homes, configs); not part of the scored run. */
  readonly workDir: string;
  /** Episode clock in ms (the controller's timeline). */
  nowMs(): number;
  record(event: ArmEvent): void;
  /** Report model tokens; the runner enforces the token cap. */
  usage(u: ModelUsage): void;
}

/**
 * One protocol arm. `runPhase('initial')` should end with a non-final
 * `submit_finding`; `runPhase('final')` with `final: true`. The runner keeps
 * whatever was submitted when a phase ends, times out or throws.
 */
export interface ArmDriver {
  readonly arm: Arm;
  readonly label: string;
  readonly model: ArmModel;
  runPhase(ctx: ArmPhaseContext): Promise<void>;
  close?(): Promise<void>;
}
