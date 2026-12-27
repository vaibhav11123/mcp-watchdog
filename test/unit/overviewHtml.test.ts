import { describe, expect, it } from 'vitest';
import {
  renderOverviewBody,
  statusesSnapshot,
  wrapOverviewDocument,
} from '../../src/ui/overviewHtml';
import type { ServerStatus } from '../../src/monitor';
import type { McpServerConfig } from '../../src/config-core';
import { buildReview, NOT_APPROVED, type ReviewModel } from '../../src/onboarding';

const offline = (name: string): ServerStatus => ({
  name,
  state: 'disconnected',
  retryCount: 0,
  lastError: 'Awaiting approval',
});

describe('overviewHtml (V1 UI states)', () => {
  it('1. no_workspace empty shows Open a folder', () => {
    const body = renderOverviewBody(statusesSnapshot([], { kind: 'no_workspace' }, {}));
    expect(body).toMatch(/Open a folder/);
    expect(body).toMatch(/data-action="openFolder"/);
  });

  it('2. no_config empty prompts to create .cursor/mcp.json or .vscode/mcp.json', () => {
    const body = renderOverviewBody(statusesSnapshot([], { kind: 'no_config' }, {}));
    expect(body).toMatch(/Add MCP config/i);
    expect(body).toMatch(/\.cursor\/mcp\.json/);
    expect(body).toMatch(/data-action="openConfig"/);
  });

  it('3. empty_servers and ok empty never claim Open a folder', () => {
    const emptyServers = renderOverviewBody(
      statusesSnapshot([], { kind: 'empty_servers', sources: ['.vscode/mcp.json'] }, {}),
    );
    expect(emptyServers).toMatch(/no valid server entries/i);
    expect(emptyServers).toMatch(/data-action="openConfig"/);

    const okEmpty = renderOverviewBody(
      statusesSnapshot([], { kind: 'ok', sources: ['.cursor/mcp.json'] }, {}),
    );
    expect(okEmpty).not.toMatch(/Open a folder/i);
    expect(okEmpty).toMatch(/data-action="reviewTrust"/);
  });

  it('4. untrusted with folder+servers never shows Open a folder', () => {
    const snap = statusesSnapshot(
      [offline('exa'), offline('rea')],
      { kind: 'untrusted', sources: ['.cursor/mcp.json'], serverCount: 2 },
      {},
    );
    const body = renderOverviewBody(snap);
    expect(body).not.toMatch(/Open a folder/i);
    expect(body).toMatch(/Review &amp; allow/);
    expect(body).toMatch(/need your approval/i);
    expect(body).toMatch(/exa/);
    expect(body).toMatch(/Awaiting approval/);
  });

  it('untrusted empty statuses still shows approval CTA', () => {
    const body = renderOverviewBody(
      statusesSnapshot([], { kind: 'untrusted', sources: [], serverCount: 3 }, {}),
    );
    expect(body).not.toMatch(/Open a folder/i);
    expect(body).toMatch(/Review &amp; allow/);
    expect(body).toMatch(/3 MCP server/);
  });

  it('5. connecting and healthy render dual-truth labels and Reconnecting metric (never Active)', () => {
    const body = renderOverviewBody(
      statusesSnapshot(
        [
          { name: 'booting', state: 'connecting', retryCount: 0 },
          {
            name: 'echo',
            state: 'healthy',
            retryCount: 0,
            lastPingMs: 10,
            probeMode: 'persistent',
            toolCount: 3,
          },
        ],
        { kind: 'ok', sources: ['.cursor/mcp.json'] },
        { echo: [9, 10, 12] },
      ),
    );
    expect(body).toMatch(/Reconnecting/);
    expect(body).toMatch(/1 reconnecting · 1\/2 healthy/);
    expect(body).toMatch(/echo/);
    expect(body).toMatch(/10 ms · persistent · 3 tools/);
    expect(body).not.toMatch(/>Active</);
    expect(body).not.toMatch(/What this shows/);
    expect(body).not.toMatch(/Next step:/);
  });

  it('6. failed/degraded row redacts secrets, shows cause sentence, first action, and Editor session: Unknown', () => {
    const snap = statusesSnapshot(
      [
        {
          name: 'posthog',
          state: 'failed',
          retryCount: 1,
          lastError: 'No token provided. Please provide a valid token.',
          failureContext: `Authorization: Bearer ${'sk-ant-' + 'secret1234567890'}\nGITHUB_TOKEN=${'ghp_' + 'supersecret9876543210'}\nNo token provided. Please provide a valid token.`,
          guardNote: `Token hint OPENAI_API_KEY=${'sk-proj-' + 'abc123def456'} should redact`,
        },
        {
          name: 'slow-sse',
          state: 'degraded',
          retryCount: 1,
          lastError: 'MCP error -32001: Request timed out',
        },
      ],
      { kind: 'ok', sources: ['.cursor/mcp.json'] },
      {},
    );
    const body = renderOverviewBody(snap);
    expect(body).toMatch(/Missing credential/);
    expect(body).toMatch(/Show Log/);
    expect(body).toMatch(/data-action="showOutput"/);
    expect(body).not.toMatch(/data-action="reconnect"/);
    expect(body).toMatch(/Editor session: Unknown/);
    expect(body).toMatch(/Server didn't answer in time/);
    expect(body).not.toMatch(/sk-ant-secret/);
    expect(body).not.toMatch(/sk-proj-abc123/);
    expect(body).not.toMatch(/ghp_supersecret/);
    expect(body).not.toMatch(/No token provided/);
  });

  it('timeout first action Show Log opens logs (not reconnect)', () => {
    const snap = statusesSnapshot(
      [
        {
          name: 'hang',
          state: 'failed',
          retryCount: 0,
          lastError: 'MCP error -32001: Request timed out',
        },
      ],
      { kind: 'ok', sources: ['.cursor/mcp.json'] },
      {},
    );
    expect(snap.servers[0]?.firstActionId).toBe('show.log');
    expect(snap.servers[0]?.firstActionLabel).toBe('Show Log');
    const body = renderOverviewBody(snap);
    expect(body).toMatch(/Server didn't answer in time/);
    expect(body).toMatch(/<button class="link" data-action="showOutput">Show Log<\/button>/);
    expect(body).not.toMatch(/data-action="reconnect"/);
  });

  it('7. accepted failure row keeps Accepted badge and metadata without dropping diagnosis', () => {
    const body = renderOverviewBody(
      statusesSnapshot(
        [
          {
            name: 'flaky-optional',
            state: 'failed',
            retryCount: 2,
            lastError: 'connect ECONNREFUSED 127.0.0.1:9999',
            accepted: true,
          },
        ],
        { kind: 'ok', sources: ['.vscode/mcp.json'] },
        {},
      ),
    );
    expect(body).toMatch(/\(Accepted\)/);
    expect(body).toMatch(/· accepted/);
    expect(body).toMatch(/Network or HTTP transport failed/);
  });

  it('8. Fix outcomes surface Verified: resolved, unresolved, and worsened distinctly', () => {
    const body = renderOverviewBody(
      statusesSnapshot(
        [
          {
            name: 'fixed-srv',
            state: 'healthy',
            retryCount: 0,
            lastPingMs: 12,
            verifiedOutcome: 'resolved',
          },
          {
            name: 'stuck-srv',
            state: 'failed',
            retryCount: 1,
            lastError: 'Max retries exceeded',
            verifiedOutcome: 'unresolved',
          },
          {
            name: 'worse-srv',
            state: 'failed',
            retryCount: 2,
            lastError: 'spawn ENOENT',
            verifiedOutcome: 'worsened',
          },
        ],
        { kind: 'ok', sources: ['.cursor/mcp.json'] },
        {},
      ),
    );
    expect(body).toMatch(/Verified: resolved/);
    expect(body).toMatch(/Verified: unresolved/);
    expect(body).toMatch(/Verified: worsened/);
  });

  it('9. disabled, flapping, and multi-root sources render cleanly without leaking secrets', () => {
    const body = renderOverviewBody(
      statusesSnapshot(
        [
          {
            name: 'muted-srv',
            state: 'disconnected',
            retryCount: 0,
            disabled: true,
            lastError: 'Disabled via settings (API_KEY=secret-should-redact)',
          },
          {
            name: 'bounce-srv',
            state: 'degraded',
            retryCount: 4,
            flapping: true,
            lastError: 'Connection closed',
          },
        ],
        {
          kind: 'ok',
          sources: ['/root-a/.vscode/mcp.json', '/root-b/.cursor/mcp.json'],
        },
        {},
      ),
    );
    expect(body).toMatch(/· disabled/);
    expect(body).toMatch(/· flapping/);
    expect(body).not.toMatch(/secret-should-redact/);
  });

  it('10. Catalog Guard states (config_wrapped, provider, unsupported_transport) render bounded labels', () => {
    const body = renderOverviewBody(
      statusesSnapshot(
        [
          {
            name: 'wrapped-stdio',
            state: 'healthy',
            retryCount: 0,
            lastPingMs: 8,
            guardMode: 'config_wrapped',
            guardNote: 'Guarded stdio proxy active',
          },
          {
            name: 'provider-stdio',
            state: 'healthy',
            retryCount: 0,
            lastPingMs: 9,
            guardMode: 'provider',
            guardNote: 'Guarded via VS Code provider (host catalog unverified)',
          },
          {
            name: 'remote-http',
            state: 'healthy',
            retryCount: 0,
            lastPingMs: 25,
            guardMode: 'unsupported_transport',
            guardNote: 'Remote HTTP/SSE transport is outside stdio proxy guard',
          },
        ],
        { kind: 'ok', sources: ['.vscode/mcp.json'] },
        {},
      ),
    );
    expect(body).toMatch(/wrapped-stdio[\s\S]*· Catalog Guard/);
    expect(body).toMatch(/Guarded via VS Code provider \(host catalog unverified\)/);
    expect(body).toMatch(/· Guard unsupported \(stdio only\)/);
    expect(body).toMatch(/Remote HTTP\/SSE transport is outside stdio proxy guard/);
  });

  it('document chrome clamps horizontal overflow, adds visible keyboard focus, and escapes XSS', () => {
    const body = renderOverviewBody(
      statusesSnapshot(
        [
          {
            name: '<script>alert(1)</script>',
            state: 'disconnected',
            retryCount: 0,
            lastError: '<img src=x onerror=alert(1)>',
          },
        ],
        { kind: 'ok', sources: ['.cursor/mcp.json'] },
        {},
      ),
    );
    expect(body).not.toMatch(/<script>/);
    expect(body).toMatch(/&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

    const doc = wrapOverviewDocument(body, 'nonce-123');
    expect(doc).toMatch(/overflow-x:\s*hidden/);
    expect(doc).toMatch(/button:focus-visible\s*\{[^}]*outline:/);
    expect(doc).toMatch(/overflow-wrap:\s*anywhere/);
  });
});

describe('overviewHtml first run', () => {
  const reviewServers = (): Record<string, McpServerConfig> => ({
    notes: { type: 'stdio', command: 'node', args: ['notes.js'], env: { NOTES_TOKEN: 'sk-hide' } },
    remote: { type: 'http', url: 'https://mcp.example.com/mcp?key=abc' },
  });
  const makeReview = (firstTime = true, count = 2): ReviewModel => {
    const servers: Record<string, McpServerConfig> = {};
    for (let i = 0; i < count; i++) {
      const [name, cfg] = Object.entries(reviewServers())[i % 2];
      servers[i < 2 ? name : `${name}-${i}`] = cfg;
    }
    return buildReview({
      fingerprint: 'fp-123',
      servers,
      origins: {},
      sources: ['app/.cursor/mcp.json'],
      approval: undefined,
      firstTime,
      isEnabled: () => true,
      plan: {
        probeMode: 'interval',
        pingIntervalMs: 30_000,
        listsTools: false,
        authProbeServers: [],
      },
    });
  };
  const untrusted = {
    kind: 'untrusted' as const,
    sources: ['app/.cursor/mcp.json'],
    serverCount: 2,
  };

  it('review is the single approval step: found servers, what allow does, what is unknown', () => {
    const body = renderOverviewBody(
      statusesSnapshot(
        [offline('notes'), offline('remote')],
        untrusted,
        {},
        { review: makeReview() },
      ),
    );
    expect(body).toMatch(/checks that the MCP servers in your editor config respond/);
    expect(body).toMatch(/Found 2 MCP servers/);
    expect(body).toMatch(/From app\/\.cursor\/mcp\.json/);
    expect(body).toMatch(/Starts <span class="target">node notes\.js<\/span>/);
    expect(body).toMatch(
      /Connects to <span class="target">https:\/\/mcp\.example\.com\/mcp<\/span>/,
    );
    expect(body).toMatch(/Env: NOTES_TOKEN \(values hidden\)/);
    expect(body).toMatch(/If you allow/);
    expect(body).toMatch(/It never calls a tool\./);
    expect(body).toMatch(/What Watchdog cannot see/);
    expect(body).toMatch(
      /data-action="approveReview" data-fingerprint="fp-123">Allow and run first check/,
    );
    expect(body).toMatch(/data-action="reviewTrust">Choose servers…/);
    expect(body).toMatch(/data-action="deferReview">Not now/);
    expect(body).toMatch(/Nothing has started yet/);
    expect(body).not.toMatch(/sk-hide|key=abc/);
    expect(body).not.toMatch(/Healthy ·|class="dot ok"/);
  });

  it('returning users skip the introduction; long lists fold', () => {
    const body = renderOverviewBody(
      statusesSnapshot([], { ...untrusted, serverCount: 9 }, {}, { review: makeReview(false, 9) }),
    );
    expect(body).not.toMatch(/checks that the MCP servers in your editor config respond/);
    expect(body).toMatch(/<summary>Show 3 more<\/summary>/);
  });

  it('a changed config says so and tags changed servers', () => {
    const review = { ...makeReview(false), changedSinceApproval: true };
    review.servers[1] = { ...review.servers[1], change: 'new' as const };
    const body = renderOverviewBody(statusesSnapshot([], untrusted, {}, { review }));
    expect(body).toMatch(/Your MCP config changed since you last approved it/);
    expect(body).toMatch(/<span class="tag">new<\/span>/);
  });

  it('Not now collapses to a one-line state that can resume', () => {
    const body = renderOverviewBody(
      statusesSnapshot([offline('notes')], untrusted, {}, { review: makeReview(), deferred: true }),
    );
    expect(body).toMatch(
      /Not checking the 2 MCP servers in this folder\. Nothing has been started\./,
    );
    expect(body).toMatch(/data-action="resumeReview"/);
    expect(body).not.toMatch(/approveReview/);
  });

  it('restricted mode explains the pause and offers workspace trust, never approval', () => {
    const body = renderOverviewBody(statusesSnapshot([], { kind: 'restricted' }, {}));
    expect(body).toMatch(/Restricted Mode/);
    expect(body).toMatch(/does not read its MCP config or start any server/);
    expect(body).toMatch(/data-action="manageTrust"/);
    expect(body).not.toMatch(/approveReview|reviewTrust/);
  });

  it('no config lists where Watchdog looked; the demo button waits for the demo command', () => {
    const locations = [
      { label: 'app/.cursor/mcp.json', path: '/w/app/.cursor/mcp.json' },
      { label: '~/.cursor/mcp.json', path: '/home/u/.cursor/mcp.json' },
    ];
    const without = renderOverviewBody(
      statusesSnapshot([], { kind: 'no_config' }, {}, { searchLocations: locations }),
    );
    expect(without).toMatch(/No MCP config found/);
    expect(without).toMatch(/Where Watchdog looked/);
    expect(without).toMatch(
      /<li title="\/w\/app\/\.cursor\/mcp\.json">app\/\.cursor\/mcp\.json<\/li>/,
    );
    expect(without).toMatch(/data-action="openConfig">Create MCP config/);
    expect(without).not.toMatch(/openDemo/);

    const withDemo = renderOverviewBody(
      statusesSnapshot([], { kind: 'no_config' }, {}, { demoAvailable: true }),
    );
    expect(withDemo).toMatch(/data-action="openDemo">Try the demo/);
  });

  it('first check reads Checking, not reconnecting; results carry the dual-truth note', () => {
    const checking = renderOverviewBody(
      statusesSnapshot(
        [
          { name: 'a', state: 'connecting', retryCount: 0 },
          { name: 'b', state: 'connecting', retryCount: 0 },
        ],
        { kind: 'ok', sources: [] },
        {},
      ),
    );
    expect(checking).toMatch(/Checking 2 servers…/);
    expect(checking).toMatch(/does not read your editor's MCP session/);
  });

  it('servers left out of approval read Not approved and do not count as unhealthy', () => {
    const body = renderOverviewBody(
      statusesSnapshot(
        [
          { name: 'a', state: 'healthy', retryCount: 0, lastPingMs: 4 },
          { name: 'b', state: 'disconnected', retryCount: 0, lastError: NOT_APPROVED },
        ],
        { kind: 'ok', sources: [] },
        {},
      ),
    );
    expect(body).toMatch(/All 1 servers healthy/);
    expect(body).toMatch(/Not approved · —/);
    expect(body).not.toMatch(/Not in trusted subset/);
  });
});
