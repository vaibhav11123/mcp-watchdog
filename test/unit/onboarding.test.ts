import { describe, expect, it } from 'vitest';
import type { McpServerConfig } from '../../src/config-core';
import {
  buildReview,
  mcpConfigSkeleton,
  onboardingStage,
  resolveOnboardingState,
  type ProbePlan,
} from '../../src/onboarding';
import { computeServerFingerprints, computeServerSetFingerprint } from '../../src/trust';

const plan: ProbePlan = {
  probeMode: 'interval',
  pingIntervalMs: 30_000,
  listsTools: false,
  authProbeServers: [],
};

const servers = (): Record<string, McpServerConfig> => ({
  notes: {
    type: 'stdio',
    command: 'node',
    args: ['server.js', '--api-key=fixture-abcdefghijklmnopqrstuvwx'],
    env: { NOTES_TOKEN: 'sk-never-render-me', A_FLAG: '1' },
  },
  search: {
    type: 'http',
    url: 'https://search.example.com/mcp?token=hunter2',
    headers: { Authorization: 'Bearer secret-value' },
  },
});

function review(overrides: Partial<Parameters<typeof buildReview>[0]> = {}) {
  const s = overrides.servers ?? servers();
  return buildReview({
    fingerprint: computeServerSetFingerprint(s),
    servers: s,
    origins: { notes: { path: '/w/.cursor/mcp.json', label: 'w/.cursor/mcp.json' } },
    sources: ['w/.cursor/mcp.json'],
    approval: undefined,
    firstTime: true,
    isEnabled: () => true,
    plan,
    ...overrides,
  });
}

describe('resolveOnboardingState', () => {
  it('treats an empty profile as a fresh install and records the version', () => {
    const r = resolveOnboardingState(undefined, [], '0.7.0');
    expect(r.installKind).toBe('fresh');
    expect(r.state).toEqual({ firstSeenVersion: '0.7.0', approvedOnce: false });
    expect(r.changed).toBe(true);
  });

  it('keeps a stored record as is and never re-onboards', () => {
    const stored = { firstSeenVersion: '0.6.1', approvedOnce: true };
    const r = resolveOnboardingState(stored, ['mcpWatchdog.onboarding'], '0.7.0');
    expect(r.installKind).toBe('existing');
    expect(r.state).toBe(stored);
    expect(r.changed).toBe(false);
  });

  it('counts installs from before onboarding as existing', () => {
    const legacy = resolveOnboardingState(undefined, ['mcpWatchdog.didFirstOpenNudge'], '0.7.0');
    expect(legacy.installKind).toBe('existing');
    expect(legacy.state.approvedOnce).toBe(false);

    const approved = resolveOnboardingState(undefined, ['mcpWatchdog.trust./w'], '0.7.0');
    expect(approved.installKind).toBe('existing');
    expect(approved.state).toEqual({ firstSeenVersion: 'unknown', approvedOnce: true });
  });

  it('ignores a malformed stored record', () => {
    expect(resolveOnboardingState({ approvedOnce: 'yes' }, [], '0.7.0').installKind).toBe('fresh');
  });
});

describe('onboardingStage', () => {
  it('maps config status and deferral to one stage', () => {
    expect(onboardingStage({ kind: 'restricted' }, false)).toBe('restricted');
    expect(onboardingStage({ kind: 'no_workspace' }, false)).toBe('no_workspace');
    expect(onboardingStage({ kind: 'no_config' }, false)).toBe('no_config');
    expect(onboardingStage({ kind: 'empty_servers', sources: [] }, false)).toBe('empty_servers');
    const untrusted = { kind: 'untrusted' as const, sources: [], serverCount: 1 };
    expect(onboardingStage(untrusted, false)).toBe('review');
    expect(onboardingStage(untrusted, true)).toBe('deferred');
    expect(onboardingStage({ kind: 'ok', sources: [] }, true)).toBe('monitoring');
  });
});

describe('buildReview', () => {
  it('lists what each server starts or opens without secret values', () => {
    const r = review();
    const json = JSON.stringify(r);
    expect(json).not.toContain('sk-never-render-me');
    expect(json).not.toContain('secret-value');
    expect(json).not.toContain('hunter2');
    expect(json).not.toContain('abcdefghijklmnopqrstuvwx');
    const notes = r.servers.find((s) => s.name === 'notes')!;
    expect(notes.transport).toBe('stdio');
    expect(notes.target).toMatch(/^node server\.js/);
    expect(notes.secretNames).toEqual(['A_FLAG', 'NOTES_TOKEN']);
    expect(notes.source).toBe('w/.cursor/mcp.json');
    const search = r.servers.find((s) => s.name === 'search')!;
    expect(search.target).toBe('https://search.example.com/mcp');
    expect(search.secretNames).toEqual(['Authorization']);
  });

  it('says what approval allows and what stays unknown', () => {
    const r = review();
    expect(r.allows[0]).toBe(
      'Watchdog will start 1 command and connect to 1 URL listed here, as your editor would.',
    );
    expect(r.allows).toContain(
      'Every 30 s it connects, sends MCP initialize and ping, then disconnects.',
    );
    expect(r.allows).toContain('It never calls a tool.');
    expect(r.unknowns.join(' ')).toMatch(/editor's own MCP session/);
    expect(r.firstTime).toBe(true);
    expect(r.changedSinceApproval).toBe(false);
  });

  it('describes persistent mode, tool listing and auth probes truthfully', () => {
    const r = review({
      plan: {
        probeMode: 'persistent',
        pingIntervalMs: 60_000,
        listsTools: true,
        authProbeServers: ['search'],
      },
    });
    expect(r.allows).toContain(
      'It keeps one connection open per server and sends an MCP ping every minute.',
    );
    expect(r.allows).toContain('Exception: it calls the auth-probe tool you set for search.');
    expect(r.allows.join(' ')).not.toMatch(/never calls a tool/);
  });

  it('marks servers turned off in settings as not starting', () => {
    const r = review({ isEnabled: (n) => n !== 'search' });
    expect(r.servers.find((s) => s.name === 'search')!.willStart).toBe(false);
    expect(r.allows[0]).toBe('Watchdog will start 1 command listed here, as your editor would.');
    expect(r.allows).toContain('1 server is turned off in settings and will not start.');
  });

  it('marks new and changed servers against the previous approval', () => {
    const before = servers();
    const after: Record<string, McpServerConfig> = {
      ...before,
      search: { type: 'http', url: 'https://other.example.com/mcp' },
      extra: { type: 'stdio', command: 'uvx', args: ['extra-mcp'] },
    };
    const r = review({
      servers: after,
      firstTime: false,
      approval: {
        fingerprint: computeServerSetFingerprint(before),
        allowedServers: Object.keys(before),
        serverFingerprints: computeServerFingerprints(before),
      },
    });
    expect(r.changedSinceApproval).toBe(true);
    expect(r.servers.find((s) => s.name === 'notes')!.change).toBeUndefined();
    expect(r.servers.find((s) => s.name === 'search')!.change).toBe('changed');
    expect(r.servers.find((s) => s.name === 'extra')!.change).toBe('new');
  });

  it('shows no change markers for approvals stored by older releases', () => {
    const r = review({
      firstTime: false,
      approval: { fingerprint: 'old', allowedServers: ['notes'] },
    });
    expect(r.changedSinceApproval).toBe(true);
    expect(r.servers.every((s) => s.change === undefined)).toBe(true);
  });
});

describe('buildReview home paths', () => {
  it('shows the home folder as ~', () => {
    const r = review({
      servers: { local: { type: 'stdio', command: '/home/dev/bin/mcp', args: ['/home/dev/x'] } },
      homeDir: '/home/dev',
    });
    expect(r.servers[0].target).toBe('~/bin/mcp ~/x');
  });
});

describe('mcpConfigSkeleton', () => {
  it('writes an empty Cursor-style config with no servers', () => {
    expect(JSON.parse(mcpConfigSkeleton('.cursor/mcp.json'))).toEqual({ mcpServers: {} });
  });

  it('writes an empty VS Code config with no servers', () => {
    expect(JSON.parse(mcpConfigSkeleton('.vscode/mcp.json'))).toEqual({ servers: {} });
    expect(mcpConfigSkeleton('.vscode\\mcp.json')).not.toMatch(/command|npx|url/);
  });
});
