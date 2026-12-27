import { describe, expect, it } from 'vitest';
import {
  loadCapabilityManifest,
  runCapabilitiesCommand,
} from '../../../packages/core/src/capabilities/command';
import { deriveCapabilityManifest } from '../../../packages/core/src/capabilities/derive';
import {
  CAPABILITY_STATUSES,
  validateCapabilityManifest,
} from '../../../packages/core/src/capabilities/schema';
import { baseFacts, health, setting } from './fixtures';

const manifest = deriveCapabilityManifest(
  baseFacts(),
  [health, setting('count', 'mcpWatchdog.checkEmptyTools')],
  'test',
).manifest;

describe('committed capability manifest', () => {
  it('loads and validates', () => {
    const m = loadCapabilityManifest();
    expect(m.statuses).toEqual([...CAPABILITY_STATUSES]);
    expect(m.capabilities.length).toBeGreaterThan(10);
  });

  it('never uses internal code names in customer-facing text', () => {
    for (const c of loadCapabilityManifest().capabilities) {
      expect(`${c.name} ${c.description}`).not.toMatch(/\b(?:[A-Z]{1,4}-?\d{2,}|ea-x\d+|FD-\d+)\b/);
    }
  });
});

describe('validateCapabilityManifest', () => {
  it('rejects an unknown status, a missing reason and missing evidence', () => {
    const bad = structuredClone(manifest) as unknown as {
      capabilities: Array<{
        environments: Record<string, { status: string; reason?: string; evidence: unknown[] }>;
      }>;
    };
    bad.capabilities[0]!.environments['vscode-extension']!.status = 'beta';
    bad.capabilities[1]!.environments['vscode-extension']!.reason = undefined;
    bad.capabilities[1]!.environments['source-checkout']!.evidence = [];
    const errors = validateCapabilityManifest(bad);
    expect(errors).toContain('capability health in vscode-extension: unknown status beta');
    expect(errors).toContain('capability count in vscode-extension: opt-in needs a reason');
    expect(errors).toContain('capability count in source-checkout: no evidence');
    expect(() => loadCapabilityManifest(bad)).toThrow(/invalid capability manifest/);
  });

  it('rejects a wrong schema id', () => {
    expect(validateCapabilityManifest({ ...manifest, schema: 'x/v2' })).toContain(
      'schema must be mcp-watchdog/capabilities/v1',
    );
  });
});

describe('runCapabilitiesCommand', () => {
  it('prints the manifest as JSON', () => {
    const out = runCapabilitiesCommand(['capabilities', '--json'], manifest);
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual(manifest);
  });

  it('prints one environment as JSON', () => {
    const out = runCapabilitiesCommand(['--json', '--environment', 'vscode-extension'], manifest);
    const view = JSON.parse(out.stdout) as { capabilities: Array<{ id: string; status: string }> };
    expect(view.capabilities).toEqual([
      expect.objectContaining({ id: 'health', status: 'available' }),
      expect.objectContaining({ id: 'count', status: 'opt-in' }),
    ]);
  });

  it('prints text for present environments and names the absent ones', () => {
    const out = runCapabilitiesCommand([], manifest);
    expect(out.stdout).toContain('VS Code / Open VSX extension\n  available      Health');
    expect(out.stdout).toContain(
      'opt-in         count (Off until you turn on mcpWatchdog.checkEmptyTools.)',
    );
    expect(out.stdout).toContain(
      'Not in this repository yet: npm package, Agent Skill, MCP server adapter.',
    );
  });

  it('exits 2 on a usage error', () => {
    expect(runCapabilitiesCommand(['--environment', 'nope'], manifest).exitCode).toBe(2);
    expect(runCapabilitiesCommand(['--bogus'], manifest).exitCode).toBe(2);
  });
});
