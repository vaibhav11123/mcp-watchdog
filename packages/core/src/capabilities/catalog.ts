import type { EnvironmentId, Surface } from './schema';

/**
 * The checks that decide whether a capability is present. A capability's
 * status in an environment is derived from these checks, never stated.
 *
 * - `vscode-command`: contributed in package.json and registered by the bundled extension.
 * - `vscode-setting`: contributed and read by the bundled extension. With `gate`, a default
 *   that is off (false, empty) makes the capability opt-in. A setting tagged `experimental`
 *   or `preview` makes it experimental.
 * - `bundle-module`: the source file is an input of the environment's shipped bundle. The
 *   extension counts the CLI bundle too when the VSIX ships it (the extension runs it).
 * - `cli-command`: the built CLI's `--help` lists the command.
 * - `skill-entry`: a skill file present in source and the staged npm package.
 * - `source-entry`: a runnable entry point in shared product source; reachable from a clone
 *   only, so the capability is experimental there.
 * - `research`: lives under a research package; research-only in a source checkout.
 */
export type Probe =
  | { kind: 'vscode-command'; id: string }
  | { kind: 'vscode-setting'; key: string; property?: string; gate?: boolean }
  | { kind: 'bundle-module'; path: string }
  | { kind: 'cli-command'; name: string }
  | { kind: 'skill-entry'; path: string }
  | { kind: 'source-entry'; path: string }
  | { kind: 'research'; path: string; npmScript?: string };

export interface CapabilityDefinition {
  id: string;
  /** Customer-facing name and one-line description: plain language, no internal code names. */
  name: string;
  description: string;
  /** Surfaces this capability is meant to be offered on. */
  surfaces: Surface[];
  checks: Partial<Record<EnvironmentId, Probe[]>>;
}

const cli = (name: string): Probe => ({ kind: 'cli-command', name });
const mod = (path: string): Probe => ({ kind: 'bundle-module', path });
const cmd = (id: string): Probe => ({ kind: 'vscode-command', id });
const investigation: Probe = {
  kind: 'vscode-setting',
  key: 'mcpWatchdog.investigation.enabled',
  gate: true,
};

/** Same checks in a source checkout and in the npm package: both run the bundled CLI. */
function cliChecks(...probes: Probe[]): Partial<Record<EnvironmentId, Probe[]>> {
  return { 'source-checkout': probes, 'npm-cli': probes };
}

export const CAPABILITY_CATALOG: readonly CapabilityDefinition[] = [
  {
    id: 'agent-skill-guidance',
    name: 'Agent Skill guidance',
    description:
      'Packages instructions for coding agents to diagnose servers, request approval and verify fixes using the CLI.',
    surfaces: ['agent-skill'],
    checks: {
      'agent-skill': [
        { kind: 'skill-entry', path: 'skills/mcp-watchdog/SKILL.md' },
        { kind: 'skill-entry', path: 'skills/mcp-watchdog/references/approval.md' },
        { kind: 'skill-entry', path: 'skills/mcp-watchdog/references/commands.md' },
        { kind: 'skill-entry', path: 'skills/mcp-watchdog/references/contract.md' },
        cli('doctor'),
        cli('fix'),
      ],
    },
  },
  {
    id: 'cli-config-discovery',
    name: 'Seven-host terminal config discovery',
    description:
      'The CLI discovers user and project MCP configuration for seven hosts and identifies the winning configuration layer.',
    surfaces: ['cli'],
    checks: cliChecks(cli('doctor'), mod('src/cli/hostConfig.ts')),
  },
  {
    id: 'server-health',
    name: 'Server health checks',
    description:
      "Opens Watchdog's own connection to each approved MCP server and reports whether it is healthy, degraded or failed.",
    surfaces: ['extension', 'cli', 'agent-skill', 'mcp-adapter'],
    checks: {
      'vscode-extension': [cmd('mcpWatchdog.showStatus'), mod('src/monitor.ts')],
      ...cliChecks(cli('doctor'), mod('src/monitor.ts')),
    },
  },
  {
    id: 'approval-gate',
    name: 'Approval before connecting',
    description:
      'Launches no server command and contacts no server URL until you approve that server.',
    surfaces: ['extension', 'cli'],
    checks: {
      'vscode-extension': [
        cmd('mcpWatchdog.reviewTrust'),
        { kind: 'vscode-setting', key: 'mcpWatchdog.requireApproval', gate: true },
        mod('src/trust.ts'),
      ],
    },
  },
  {
    id: 'config-discovery',
    name: 'Finds your MCP configs',
    description:
      'Reads MCP server configs from Cursor, VS Code, Windsurf, Claude Code and Claude Desktop, at workspace and user level.',
    surfaces: ['extension', 'cli'],
    checks: {
      'vscode-extension': [cmd('mcpWatchdog.openMcpConfig'), mod('src/config-core.ts')],
    },
  },
  {
    id: 'cause-and-fix',
    name: 'Failure cause and guided fix',
    description:
      'Names the likely cause of a failure in plain language and offers a fix that backs up your config first.',
    surfaces: ['extension', 'cli', 'agent-skill', 'mcp-adapter'],
    checks: {
      'vscode-extension': [
        cmd('mcpWatchdog.fixFailure'),
        mod('packages/probe-core/src/diagnostics/diagnose.ts'),
      ],
      ...cliChecks(
        cli('fix'),
        cli('restore'),
        mod('packages/probe-core/src/diagnostics/diagnose.ts'),
      ),
    },
  },
  {
    id: 'verified-recovery',
    name: 'Verified recovery',
    description:
      'After a fix, checks the server again and reports whether recovery actually worked.',
    surfaces: ['extension', 'cli', 'agent-skill', 'mcp-adapter'],
    checks: {
      'vscode-extension': [mod('src/verifyRecovery.ts'), mod('src/verifiedOutcome.ts')],
      ...cliChecks(cli('fix'), mod('src/verifyRecovery.ts')),
    },
  },
  {
    id: 'config-lint',
    name: 'Config problems in the Problems panel',
    description:
      'Flags invalid JSON, a missing servers block, or an entry with neither a command nor a URL in your MCP config.',
    surfaces: ['extension'],
    checks: {
      'vscode-extension': [
        { kind: 'vscode-setting', key: 'mcpWatchdog.diagnostics.enabled', gate: true },
        mod('src/configDiagnostics.ts'),
      ],
    },
  },
  {
    id: 'incident-export',
    name: 'Incident timeline export',
    description: 'Saves the recent health changes of your servers as a Markdown timeline.',
    surfaces: ['extension'],
    checks: {
      'vscode-extension': [cmd('mcpWatchdog.exportIncidentMarkdown'), mod('src/incidents.ts')],
    },
  },
  {
    id: 'tool-count',
    name: 'Tool count check',
    description: 'After a successful check, lists the server’s tools and shows how many it offers.',
    surfaces: ['extension'],
    checks: {
      'vscode-extension': [
        { kind: 'vscode-setting', key: 'mcpWatchdog.checkEmptyTools', gate: true },
        mod('src/monitor.ts'),
      ],
    },
  },
  {
    id: 'tool-change-alerts',
    name: 'Tool list change alerts',
    description: 'Tells you when the set of tool names a server offers changes.',
    surfaces: ['extension'],
    checks: {
      'vscode-extension': [
        { kind: 'vscode-setting', key: 'mcpWatchdog.detectToolDrift', gate: true },
        mod('packages/probe-core/src/fingerprint.ts'),
      ],
    },
  },
  {
    id: 'http-reachability',
    name: 'HTTP reachability pre-check',
    description:
      'Before a full MCP check of an HTTP server, tests whether its URL answers at all, to separate network problems from MCP problems.',
    surfaces: ['extension'],
    checks: {
      'vscode-extension': [
        { kind: 'vscode-setting', key: 'mcpWatchdog.passiveHttpProbe', gate: true },
        mod('src/passiveHttp.ts'),
      ],
    },
  },
  {
    id: 'credential-check',
    name: 'Credential check',
    description:
      'Calls one tool you choose after each successful check, to confirm the server’s credentials still work.',
    surfaces: ['extension'],
    checks: {
      'vscode-extension': [
        {
          kind: 'vscode-setting',
          key: 'mcpWatchdog.perServer',
          property: 'authProbe',
          gate: true,
        },
      ],
    },
  },
  {
    id: 'catalog-guard',
    name: 'Catalog Guard',
    description:
      'Routes a stdio server through Watchdog so an out-of-date tool list cannot replace a newer one.',
    surfaces: ['extension', 'cli'],
    checks: {
      'vscode-extension': [
        cmd('mcpWatchdog.enableCatalogGuard'),
        cmd('mcpWatchdog.disableCatalogGuard'),
        { kind: 'vscode-setting', key: 'mcpWatchdog.catalogGuard.enabledServers', gate: true },
        mod('packages/probe-core/src/guard/catalogGuard.ts'),
      ],
      ...cliChecks(cli('guard'), mod('packages/probe-core/src/guard/catalogGuard.ts')),
    },
  },
  {
    id: 'cloud-bridge',
    name: 'Self-hosted Watchdog Cloud',
    description:
      'Sends server names and health changes, never secrets, to a Watchdog Cloud you host yourself.',
    surfaces: ['extension'],
    checks: {
      'vscode-extension': [
        { kind: 'vscode-setting', key: 'mcpWatchdog.cloudBridge.enabled', gate: true },
        mod('src/cloudBridge.ts'),
      ],
    },
  },
  {
    id: 'session-recording',
    name: 'Session recording',
    description:
      'Records the MCP messages between an agent and one stdio server, keeping secret values out of the log.',
    surfaces: ['extension', 'cli'],
    checks: {
      'vscode-extension': [cmd('mcpWatchdog.investigateServer'), investigation],
      'source-checkout': [
        cli('record'),
        { kind: 'source-entry', path: 'packages/core/src/wiretap/proxyMain.ts' },
      ],
      'npm-cli': [cli('record')],
    },
  },
  {
    id: 'effective-access',
    name: 'Effective access check',
    description:
      'From a recorded session, works out which files an agent could actually reach through a filesystem server, compared with what was configured.',
    surfaces: ['extension', 'cli', 'agent-skill', 'mcp-adapter'],
    checks: {
      'vscode-extension': [
        cmd('mcpWatchdog.stopInvestigation'),
        investigation,
        mod('packages/core/src/access/diagnostic/offline.ts'),
      ],
      'source-checkout': [
        cli('investigate'),
        { kind: 'source-entry', path: 'packages/core/src/access/diagnostic/cli.ts' },
      ],
      'npm-cli': [cli('investigate')],
    },
  },
  {
    id: 'evidence-report',
    name: 'Shareable evidence report',
    description:
      'Writes a self-contained report folder with findings, the recorded trace and file digests, redacted for sharing.',
    surfaces: ['extension', 'cli', 'agent-skill', 'mcp-adapter'],
    checks: {
      'vscode-extension': [
        cmd('mcpWatchdog.stopInvestigation'),
        investigation,
        mod('packages/core/src/report/build.ts'),
      ],
      ...cliChecks(cli('report'), mod('packages/core/src/report/build.ts')),
    },
  },
  {
    id: 'safe-demo',
    name: 'Safe synthetic demo',
    description:
      'Demonstrates diagnosis and verified recovery on temporary synthetic servers without accessing your configuration or model credentials.',
    surfaces: ['extension', 'cli'],
    checks: {
      'vscode-extension': [cmd('mcpWatchdog.openDemo'), mod('src/demoHost.ts')],
      ...cliChecks(cli('demo'), mod('src/demo/runDemo.ts')),
    },
  },
  {
    id: 'capability-discovery',
    name: 'Capability discovery',
    description:
      'Lists, as JSON, what this install of Watchdog can do, so agents and scripts can check before relying on a feature.',
    surfaces: ['cli', 'agent-skill', 'mcp-adapter'],
    checks: cliChecks(cli('capabilities'), mod('packages/core/src/capabilities/command.ts')),
  },
  {
    id: 'detection-benchmark',
    name: 'Detection benchmark',
    description:
      "Reruns Watchdog's checks against 31 labelled servers and reports its detection and false-alarm rates.",
    surfaces: ['cli'],
    checks: {
      'source-checkout': [
        { kind: 'research', path: 'packages/detection-harness/src/cli.ts', npmScript: 'harness' },
      ],
    },
  },
  {
    id: 'fleet-diagnosis',
    name: 'Fleet diagnosis and selective recovery',
    description:
      'Diagnoses many MCP connections together and, after a change, re-checks only the evidence that change affected.',
    surfaces: ['cli', 'agent-skill', 'mcp-adapter'],
    checks: {
      'source-checkout': [
        {
          kind: 'research',
          path: 'packages/reliability-bench/src/fleetDoctor/evidenceGraph/index.ts',
        },
      ],
    },
  },
];
