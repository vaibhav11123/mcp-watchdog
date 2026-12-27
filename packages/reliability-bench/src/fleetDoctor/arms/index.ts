/**
 * Fleet Doctor protocol arms (FD-09): the arm interface every arm (D0-D6)
 * plugs into, the shared task text, the tool host, the harness agent loop and
 * the episode runner that scores each arm with the oracle.
 *
 * Lab-only. No `vscode`.
 */
export type {
  ArmBudget,
  ArmDriver,
  ArmEvent,
  ArmModel,
  ArmPhase,
  ArmPhaseContext,
  ArmToolHost,
  ArmToolSession,
  DelegationMode,
  ModelTier,
  ModelUsage,
  StdioServerLaunch,
  ToolCallOutput,
} from './types';
export { ARM_DELEGATION, delegationInstruction, phaseTask, type DelegationContext } from './task';
export { startToolHost, type ToolHostHandle, type ToolHostOptions } from './toolHost';
export {
  SEQUENTIAL_REFUSAL,
  runAgentLoop,
  type AgentLoopOptions,
  type AgentLoopResult,
  type AgentLoopStop,
  type AgentMessage,
  type ModelPort,
  type ModelTurn,
  type ModelTurnRequest,
  type ToolCallRequest,
  type ToolConcurrency,
} from './agentLoop';
export {
  OBSERVATION_TOOLS,
  ROOTS_PROBE_TOOL,
  SCRIPTED_DIAGNOSER_ID,
  SHARED_CAUSE_MIN_CONNECTIONS,
  diagnose,
  mergeDrafts,
  partitionConnections,
  type FindingDraft,
  type SubmittedFinding,
} from './scriptedDiagnoser';
export { scriptedDiagnoserModel, scriptedStep, type ScriptedRole } from './scriptedModel';
export {
  STATIC_WORKER_COUNTS,
  createStaticWorkersDriver,
  type StaticWorkersOptions,
} from './staticWorkers';
export {
  NATIVE_CHILD_COUNTS,
  createNativeSwarmDriver,
  nativeSwarmPolicy,
  writeNativeSwarmHome,
  type NativeSwarmOptions,
} from './nativeSwarm';
export {
  ARM_RUN_FILES,
  ARM_USAGE_SCHEMA,
  runArmEpisode,
  type ArmEpisodeOptions,
  type ArmEpisodeResult,
  type ArmUsage,
  type PhaseOutcome,
  type PhaseStatus,
} from './runner';
