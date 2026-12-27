import type { FailureClass, FixStepId } from '../failureTriage';
import type { CauseId } from '../../packages/probe-core/src/diagnostics/index';
import type { ServerState } from '../monitor';
import type { ProbeMode } from '../options';

export type TelemetryEventName =
  | 'activation'
  | 'state_transition'
  | 'triage_action'
  | 'trust_decision'
  | 'settings_change'
  | 'error'
  | 'ui_command'
  | 'review_ask_shown'
  | 'review_ask_choice'
  | 'review_surface_opened';

export type TriageAction =
  | 'accept'
  | 'fix_step'
  | 'remove'
  | 'retry'
  | 'restart_editor_mcp'
  | 'mute';

export type TriageSurface = 'toast' | 'tree' | 'overview' | 'command' | 'quickpick' | 'unknown';

export type TrustOutcome = 'allowed' | 'revoked' | 'deferred';

export type SettingsKey = 'telemetry.enabled' | 'cloudBridge.enabled';

export type TransportKind = 'stdio' | 'http' | 'sse' | 'unknown';

export type ProbeModeSnapshot = ProbeMode | 'mixed' | 'none';

export type UiCommandName =
  | 'showStatus'
  | 'reconnectAll'
  | 'reconnectServer'
  | 'focusServersView'
  | 'openMcpConfig'
  | 'showOutput'
  | 'refresh'
  | 'reviewTrust'
  | 'reviewAndStart'
  | 'exportIncident'
  | 'acceptFailure'
  | 'fixFailure'
  | 'removeServer'
  | 'clearAcceptance'
  | 'starOnGitHub'
  | 'rateWatchdog'
  | 'showReviewAskPreview'
  | 'enableCatalogGuard'
  | 'disableCatalogGuard'
  | 'investigateServer'
  | 'stopInvestigation';

export type StarMethod =
  | 'gh_api'
  | 'vscode_auth'
  | 'browser'
  | 'already'
  | 'silent_gh'
  | 'silent_vscode'
  | 'silent_already'
  | 'silent_skipped';

export interface ActivationProps {
  extVersion: string;
  editor: string;
  vscodeVersion: string;
  /** Merged mcp.json server count (configured). */
  serverCount: number;
  /** Servers with an active monitor. */
  monitoringCount: number;
  probeMode: ProbeModeSnapshot;
  cloudBridgeEnabled: boolean;
  authProbeEnabledCount: number;
  $set?: Record<string, string | number | boolean>;
  $set_once?: Record<string, string | number | boolean>;
}

export interface StateTransitionProps {
  transport: TransportKind;
  stateFrom: ServerState;
  stateTo: ServerState;
  /** @deprecated prefer causeId; kept for one-minor compat. */
  failureClass?: FailureClass;
  causeId?: CauseId;
}

export interface TriageActionProps {
  action: TriageAction;
  surface: TriageSurface;
  fixStepId?: FixStepId | string;
  /** @deprecated prefer causeId; kept for one-minor compat. */
  failureClass?: FailureClass;
  causeId?: CauseId;
}

export type TrustSurface = 'overview' | 'quickpick';

export interface TrustDecisionProps {
  outcome: TrustOutcome;
  allowedCount: number;
  surface?: TrustSurface;
}

export interface SettingsChangeProps {
  key: SettingsKey;
  value: boolean;
}

export interface ErrorProps {
  where: string;
  name: string;
}

export interface UiCommandProps {
  command: UiCommandName;
  method?: StarMethod;
}

export type ReviewAskSource = 'recovery' | 'preview' | 'command';
export type ReviewAskChoiceProp = 'rate' | 'dismiss' | 'feedback';
export type ReviewSurfaceProp =
  | 'extension_open'
  | 'openvsx'
  | 'marketplace'
  | 'github_star'
  | 'issues';

export interface ReviewAskShownProps {
  source: ReviewAskSource;
}

export interface ReviewAskChoiceProps {
  choice: ReviewAskChoiceProp;
}

export interface ReviewSurfaceOpenedProps {
  surface: ReviewSurfaceProp;
}

export type EventPropsMap = {
  activation: ActivationProps;
  state_transition: StateTransitionProps;
  triage_action: TriageActionProps;
  trust_decision: TrustDecisionProps;
  settings_change: SettingsChangeProps;
  error: ErrorProps;
  ui_command: UiCommandProps;
  review_ask_shown: ReviewAskShownProps;
  review_ask_choice: ReviewAskChoiceProps;
  review_surface_opened: ReviewSurfaceOpenedProps;
};
