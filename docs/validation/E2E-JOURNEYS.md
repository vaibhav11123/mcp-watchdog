# MCP Watchdog End-to-End Validation & Visual Proof Packet

Every behavioral claim is tied to an explicit evidence layer and keeps Watchdog's independent probe, the host editor session, and the host model-facing tool catalog strictly separate.

```text
  User Action ──▶ Watchdog UI / Command / Config Edit (.vscode/mcp.json or .cursor/mcp.json)
                          │
                          ├──▶ Independent Watchdog Probe (connect -> initialize -> ping -> tools/list)
                          │        └─ proves Watchdog's own child probe state; NOT editor session
                          │
                          └──▶ Opt-in Catalog Guard (`mcp-watchdog guard -- <cmd>`)
                                   └─ forwards stdio JSON-RPC + blocks stale overwrites during held tools/list
                                   └─ Host LM (`vscode.lm.tools` / `vscode.lm.invokeTool` on VS Code)
```

## Layer Summary

| Layer | Evidence Artifact | Scope & Result | Honest Boundary |
|---|---|---|---|
| **V1 · HTML Render** | [`test/unit/overviewHtml.test.ts`](../../test/unit/overviewHtml.test.ts) | 13 deterministic UI/state checks (`no_workspace`, `no_config`, `untrusted`, `connecting`/`healthy`, `degraded`/`failed` + secret redaction, `accepted`, `resolved`/`unresolved`/`worsened`, `disabled`/`flapping`/multi-root, `Catalog Guard` + `unsupported_transport`, XSS escape, focus-visible CSS) | Pure HTML output checks; does not verify browser layout by itself |
| **V2 · Real EH UI Captures** | [`docs/validation/ui-screenshots/`](./ui-screenshots/capture-manifest.json) | 7 real VS Code `1.149.0` Extension Host screenshots across Dark Modern & Light Modern, standard and narrow (`880x760`) windows | Isolated fixture workspace (`MCP_WATCHDOG_WORKSPACE_ONLY=1`); caught & fixed `view/title` icon overflow clipping `Overview` |
| **V3 · Clean-Profile VSIX Smoke** | [`reports/validation/vsix-clean-profile-smoke.json`](../../reports/validation/vsix-clean-profile-smoke.json) | 19-file runtime-only VSIX (`5.80 MB`), zero `packages/`/`reports/`/`reproductions/`/`*.local.md`; clean install -> run -> uninstall on **VS Code `1.149.0`** and **Cursor `3.33.23`** | Cursor live interactive chat turn remains a manual pre-release check; Cursor CLI install/list/uninstall + unpacked `dist/cli.js guard` Scenario B + `.cursor/mcp.json` wrap/restore ran automatically |
| **E2E Monitor (`E2E-MONITOR-01`)** | [`reports/validation/e2e-monitor-journey.json`](../../reports/validation/e2e-monitor-journey.json) | Correlated 4-step journey from unpacked VSIX: workspace discovery -> trust blocks spawn (`0` oracle spawns) -> approve -> healthy -> staged crash (`<= 3` toast actions, `Editor session: Unknown`, zero secret leakage) -> remediation + `Verified: resolved` | Proves Watchdog probe recovery against independent server oracle; does not observe editor's own internal session |
| **E2E Guard (`E2E-GUARD-01`)** | [`reports/validation/e2e-guard-journey.json`](../../reports/validation/e2e-guard-journey.json) | Correlated 3-step journey from unpacked VSIX: opt-in `.vscode/mcp.json` wrap + backup -> VS Code `McpServerDefinitionProvider` launches `dist/cli.js guard` under Scenario B -> upstream `tools/list#1` returned stale `['alpha','beta']` while Guard delivered `gamma` and `vscode.lm.invokeTool` succeeded (`ok:gamma`) -> byte-identical SHA-256 restore | Model-facing tool proof covers VS Code LM host; other editors remain bounded per [`SUPPORT-MATRIX.md`](../engineering/SUPPORT-MATRIX.md) |
| **Customer Checks (`C1–C3`)** | [`docs/validation/customer-pilot/`](./customer-pilot/README.md) | Neutral discovery interview, moderated task protocol, and pre-registered scorecard (`status: awaiting_human_sessions`, `0` fabricated sessions) | Human sessions have not yet been conducted |

## Visual Gallery (V2 · Real Extension Host Captures)

1. [`01-untrusted-approval-dark.png`](./ui-screenshots/01-untrusted-approval-dark.png) — Untrusted workspace gate (`Watchdog: untrusted`, `Awaiting approval`, `MCP Watchdog: Trusted Servers` QuickPick)
2. [`02-healthy-and-guard-dark.png`](./ui-screenshots/02-healthy-and-guard-dark.png) — Healthy dual-truth Overview (`All 2 servers healthy`, `guarded-fixture · Catalog Guard`, `Host model catalog: Unknown`)
3. [`03-failure-toast-and-overview-dark.png`](./ui-screenshots/03-failure-toast-and-overview-dark.png) — Staged `spawn.closed` failure (`Editor session: Unknown`, `[Show Log]` guidance, 3-action failure toast, redacted secret env)
4. [`04-fix-quickpick-dark.png`](./ui-screenshots/04-fix-quickpick-dark.png) — `Fix echo (spawn.closed)` remediation picker
5. [`05-verified-resolved-dark.png`](./ui-screenshots/05-verified-resolved-dark.png) — Post-remediation `Verified: resolved` with live latency sparkline
6. [`06-guard-selector-light.png`](./ui-screenshots/06-guard-selector-light.png) — Light Modern Guard selector distinguishing stdio servers from `unsupported in stdio guard v1` HTTP entries
7. [`07-narrow-sidebar-light.png`](./ui-screenshots/07-narrow-sidebar-light.png) — Light Modern narrow (`880x760`) responsive layout with readable contrast and zero horizontal overflow

## Reproducing Locally

```bash
npm run build
npx vitest run test/unit/overviewHtml.test.ts
node scripts/capture-eh-validation.mjs
node scripts/run-validation-e2e.mjs
```
