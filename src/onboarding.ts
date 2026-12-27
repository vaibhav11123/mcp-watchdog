import type { McpConfigStatus, McpServerConfig, ServerOrigin } from './config-core';
import { computeServerFingerprints, formatServerSummary, type TrustApproval } from './trust';
import { redactSecrets } from './secretRedact';

/** Placeholder `lastError` for servers listed before the user has approved them. */
export const AWAITING_APPROVAL = 'Awaiting approval';
/** Placeholder `lastError` for servers left out of the approved subset. */
export const NOT_APPROVED = 'Not in trusted subset';

/**
 * Command the demo registers once it ships. Empty states offer "Try the demo"
 * only while this command exists, so nothing here needs to change when it lands.
 */
export const DEMO_COMMAND_ID = 'mcpWatchdog.openDemo';

export const ONBOARDING_STATE_KEY = 'mcpWatchdog.onboarding';
const LEGACY_SEEN_KEYS = ['mcpWatchdog.didFirstOpenNudge', 'mcpWatchdog.didRevealServersView'];
const TRUST_KEY_PREFIX = 'mcpWatchdog.trust.';

export interface OnboardingState {
  /** Extension version that first ran in this profile (or `unknown` for pre-onboarding installs). */
  firstSeenVersion: string;
  /** True once the user approved servers anywhere; hides the first-time introduction. */
  approvedOnce: boolean;
}

export type InstallKind = 'fresh' | 'existing';

/**
 * Reads the profile's onboarding record, creating one on first run. Installs from
 * before onboarding existed count as existing; one that already approved servers
 * never sees the introduction again.
 */
export function resolveOnboardingState(
  stored: unknown,
  globalStateKeys: readonly string[],
  version: string,
): { state: OnboardingState; installKind: InstallKind; changed: boolean } {
  if (isOnboardingState(stored)) {
    return { state: stored, installKind: 'existing', changed: false };
  }
  const approvedBefore = globalStateKeys.some((k) => k.startsWith(TRUST_KEY_PREFIX));
  const seenBefore = approvedBefore || globalStateKeys.some((k) => LEGACY_SEEN_KEYS.includes(k));
  return {
    state: {
      firstSeenVersion: seenBefore ? 'unknown' : version,
      approvedOnce: approvedBefore,
    },
    installKind: seenBefore ? 'existing' : 'fresh',
    changed: true,
  };
}

function isOnboardingState(v: unknown): v is OnboardingState {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as OnboardingState).firstSeenVersion === 'string' &&
    typeof (v as OnboardingState).approvedOnce === 'boolean'
  );
}

export type OnboardingStage =
  | 'restricted'
  | 'no_workspace'
  | 'no_config'
  | 'empty_servers'
  | 'review'
  | 'deferred'
  | 'monitoring';

export function onboardingStage(status: McpConfigStatus, deferred: boolean): OnboardingStage {
  switch (status.kind) {
    case 'restricted':
    case 'no_workspace':
    case 'no_config':
    case 'empty_servers':
      return status.kind;
    case 'untrusted':
      return deferred ? 'deferred' : 'review';
    default:
      return 'monitoring';
  }
}

export interface ProbePlan {
  probeMode: 'interval' | 'persistent';
  pingIntervalMs: number;
  listsTools: boolean;
  /** Servers with an opt-in auth probe (calls one configured tool). */
  authProbeServers: string[];
}

export interface ReviewServer {
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  /** What approval starts or opens, with credentials redacted and URL queries dropped. */
  target: string;
  source?: string;
  /** Env var names (stdio) or header names (http/sse); never values. */
  secretNames: string[];
  change?: 'new' | 'changed';
  /** False when monitoring is off for this server in settings. */
  willStart: boolean;
}

export interface ReviewModel {
  fingerprint: string;
  sources: string[];
  servers: ReviewServer[];
  /** Show the introduction (no approval yet in this profile). */
  firstTime: boolean;
  /** Earlier approval exists for this folder but the config changed since. */
  changedSinceApproval: boolean;
  allows: string[];
  unknowns: string[];
}

export function buildReview(input: {
  fingerprint: string;
  servers: Record<string, McpServerConfig>;
  origins: Record<string, ServerOrigin>;
  sources: string[];
  approval: TrustApproval | undefined;
  firstTime: boolean;
  isEnabled: (name: string) => boolean;
  plan: ProbePlan;
  /** Shown as `~` so long home paths stay readable in a narrow sidebar. */
  homeDir?: string;
}): ReviewModel {
  const previous = input.approval?.serverFingerprints;
  const current = computeServerFingerprints(input.servers);
  const servers: ReviewServer[] = Object.entries(input.servers).map(([name, cfg]) => {
    const change =
      previous === undefined
        ? undefined
        : previous[name] === undefined
          ? ('new' as const)
          : previous[name] !== current[name]
            ? ('changed' as const)
            : undefined;
    return {
      name,
      transport: cfg.type,
      target: abbreviateHome(redactSecrets(formatServerSummary(cfg)), input.homeDir),
      source: input.origins[name]?.label,
      secretNames: Object.keys(
        (cfg.type === 'stdio' ? cfg.env : 'headers' in cfg ? cfg.headers : undefined) ?? {},
      ).sort(),
      ...(change ? { change } : {}),
      willStart: input.isEnabled(name),
    };
  });
  return {
    fingerprint: input.fingerprint,
    sources: input.sources,
    servers,
    firstTime: input.firstTime,
    changedSinceApproval: input.approval !== undefined,
    allows: describeAllows(servers, input.plan),
    unknowns: [
      "Your editor's own MCP session. Healthy means Watchdog's check answered; the editor can still differ.",
    ],
  };
}

function describeAllows(servers: ReviewServer[], plan: ProbePlan): string[] {
  const starting = servers.filter((s) => s.willStart);
  const stdio = starting.filter((s) => s.transport === 'stdio').length;
  const remote = starting.length - stdio;
  const parts: string[] = [];
  if (stdio > 0) parts.push(`start ${plural(stdio, 'command')}`);
  if (remote > 0) parts.push(`connect to ${plural(remote, 'URL')}`);
  const lines: string[] = [];
  if (parts.length > 0) {
    lines.push(`Watchdog will ${parts.join(' and ')} listed here, as your editor would.`);
  }
  const every = formatInterval(plan.pingIntervalMs);
  lines.push(
    plan.probeMode === 'persistent'
      ? `It keeps one connection open per server and sends an MCP ping every ${every}.`
      : `Every ${every} it connects, sends MCP initialize and ping, then disconnects.`,
  );
  lines.push(
    plan.listsTools
      ? 'It also lists tools after each ping. It never calls a tool.'
      : 'It never calls a tool.',
  );
  if (plan.authProbeServers.length > 0) {
    lines[lines.length - 1] =
      `Exception: it calls the auth-probe tool you set for ${plan.authProbeServers.join(', ')}.`;
  }
  const skipped = servers.length - starting.length;
  if (skipped > 0) {
    lines.push(
      `${skipped === 1 ? '1 server is' : `${skipped} servers are`} turned off in settings and will not start.`,
    );
  }
  return lines;
}

function abbreviateHome(text: string, home: string | undefined): string {
  if (!home || home.length < 2) return text;
  return text.split(home).join('~');
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function formatInterval(ms: number): string {
  if (ms % 60_000 === 0) return ms === 60_000 ? 'minute' : `${ms / 60_000} min`;
  return `${Math.round(ms / 1000)} s`;
}

/** Empty config for "Create MCP config": the user adds their own servers; Watchdog never writes one. */
export function mcpConfigSkeleton(relativePath: string): string {
  const root = relativePath.replace(/\\/g, '/').startsWith('.vscode/') ? 'servers' : 'mcpServers';
  return `${JSON.stringify({ [root]: {} }, null, 2)}\n`;
}
