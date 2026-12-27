import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCapabilityManifest } from '../../../packages/core/src/capabilities/command';
import type {
  CapabilityManifest,
  CapabilityStatus,
} from '../../../packages/core/src/capabilities/schema';
import {
  CHANNELS,
  ROOT,
  TAGLINE,
  buildDistribution,
  compareDistribution,
  readPackageIdentity,
  validateRegistryEntry,
  type PackageIdentity,
} from '../../../scripts/distribution';

const committed = loadCapabilityManifest();
const pkg = await readPackageIdentity(ROOT);
const REGISTRY_NAME = 'io.github.vaibhav11123/mcp-watchdog';
const withNpm: PackageIdentity = { ...pkg, npm: { ...pkg.npm!, mcpName: REGISTRY_NAME } };

/** The committed manifest with the given environments present and capabilities set. */
function manifestWith(
  present: string[],
  statuses: Record<string, Record<string, CapabilityStatus>> = {},
  absent: string[] = [],
): CapabilityManifest {
  const m = structuredClone(committed);
  for (const e of m.environments) {
    if (present.includes(e.id)) e.present = true;
    if (absent.includes(e.id)) e.present = false;
  }
  for (const c of m.capabilities) {
    for (const [env, status] of Object.entries(statuses[c.id] ?? {})) {
      c.environments[env as keyof typeof c.environments] = {
        status,
        evidence: [{ check: 'fixture', subject: env, ok: true }],
      };
    }
  }
  return m;
}

const everything = manifestWith(['npm-cli', 'agent-skill', 'mcp-adapter'], {
  'server-health': { 'npm-cli': 'available', 'mcp-adapter': 'available' },
  'capability-discovery': { 'npm-cli': 'available' },
});

describe('committed distribution/', () => {
  it('matches what the committed capability manifest generates', () => {
    const { files, errors } = buildDistribution(committed, pkg);
    expect(errors).toEqual([]);
    expect(compareDistribution(ROOT, files)).toEqual([]);
  });

  it('records every channel with official sources and what publishing needs', () => {
    const { channels } = buildDistribution(committed, pkg);
    expect(channels.map((c) => c.id)).toEqual(CHANNELS.map((c) => c.id));
    for (const c of channels) {
      expect(c.sources.length).toBeGreaterThan(0);
      for (const s of c.sources) expect(s).toMatch(/^https:\/\//);
      expect(c.publication.length).toBeGreaterThan(10);
      if (c.status === 'not-ready') {
        expect(c.files).toEqual([]);
        expect(c.missing.length).toBeGreaterThan(0);
        expect(c.reason).toMatch(/^Waits for: /);
      }
    }
  });

  it('emits no MCP Registry entry until an installable adapter exists', () => {
    const { files, channels } = buildDistribution(committed, pkg);
    const registry = channels.find((c) => c.id === 'mcp-registry')!;
    expect(registry.status).toBe('not-ready');
    expect(registry.missing).toContain('environment:mcp-adapter');
    expect(Object.keys(files).some((f) => f.includes('mcp-registry/'))).toBe(false);
  });

  it('never claims publication', () => {
    const { files } = buildDistribution(everything, withNpm);
    for (const [file, content] of Object.entries(files)) {
      expect(content, file).not.toMatch(/\b(?:is|are|now) (?:published|listed|live)\b/i);
    }
  });
});

describe('channel readiness', () => {
  it('an adapter without an npm package is still not installable', () => {
    const m = manifestWith(['mcp-adapter'], { 'server-health': { 'mcp-adapter': 'available' } }, [
      'npm-cli',
    ]);
    const { channels, files } = buildDistribution(m, pkg);
    for (const id of ['mcp-registry', 'cursor', 'vscode-mcp', 'glama', 'awesome-mcp-servers']) {
      const c = channels.find((x) => x.id === id)!;
      expect(c.status, id).toBe('not-ready');
      expect(c.missing, id).toEqual(['environment:npm-cli']);
    }
    expect(files['distribution/mcp-registry/server.json']).toBeUndefined();
  });

  it('an npm package that cannot check server health is not ready for npm', () => {
    const m = manifestWith([], { 'server-health': { 'npm-cli': 'unsupported' } });
    const npm = buildDistribution(m, pkg).channels.find((c) => c.id === 'npm')!;
    expect(npm.status).toBe('not-ready');
    expect(npm.missing).toEqual(['capability:server-health@npm-cli']);
    expect(npm.reason).toMatch(/Server health checks is unsupported in the npm package/);
  });

  it('the npm channel mirrors the manifest pack-cli stages', () => {
    const { files, channels } = buildDistribution(committed, pkg);
    expect(channels.find((c) => c.id === 'npm')!.status).toBe('ready');
    const fields = JSON.parse(files['distribution/npm/package-fields.json']!);
    expect(fields).toMatchObject({ name: pkg.npm!.name, bin: pkg.npm!.bin });
    expect(files['distribution/npm/capabilities.md']).toMatch(/Server health checks/);
  });

  it('the registry entry needs mcpName in the staged npm manifest', () => {
    const { errors } = buildDistribution(everything, pkg);
    expect(errors.join('\n')).toMatch(/needs "mcpName": "io\.github\.vaibhav11123\/mcp-watchdog"/);
  });

  it('every channel is ready once every piece is present, and the files validate', () => {
    const { channels, files, errors } = buildDistribution(everything, withNpm);
    expect(errors).toEqual([]);
    expect(channels.filter((c) => c.status !== 'ready')).toEqual([]);

    const server = JSON.parse(files['distribution/mcp-registry/server.json']!);
    expect(server.name).toBe(REGISTRY_NAME);
    expect(validateRegistryEntry(server, '0.7.0')).toEqual([]);
    expect(server.packages[0]).toMatchObject({
      registryType: 'npm',
      identifier: 'mcp-watchdog',
      transport: { type: 'stdio' },
    });

    const npm = JSON.parse(files['distribution/npm/package-fields.json']!);
    expect(npm.mcpName).toBe(server.name);

    const cursor = JSON.parse(files['distribution/cursor/install-link.json']!);
    const url = new URL(cursor.link);
    expect(url.protocol).toBe('cursor:');
    expect(JSON.parse(Buffer.from(url.searchParams.get('config')!, 'base64').toString())).toEqual({
      command: 'npx',
      args: ['-y', 'mcp-watchdog', 'mcp'],
    });

    const vscode = JSON.parse(files['distribution/vscode-mcp/install-link.json']!);
    expect(vscode.link.startsWith('vscode:mcp/install?')).toBe(true);
    expect(vscode.byNameLink).toBe('vscode:mcp/by-name/io.github.vaibhav11123/mcp-watchdog');

    const claude = JSON.parse(files['distribution/claude-code/.claude-plugin/plugin.json']!);
    expect(claude.mcpServers['mcp-watchdog'].args).toEqual(['-y', 'mcp-watchdog', 'mcp']);

    expect(files['distribution/awesome-mcp-servers/entry.md']).toMatch(
      /^- \[vaibhav11123\/mcp-watchdog\]\(https:\/\/github\.com\/vaibhav11123\/mcp-watchdog\) \[!\[.*glama\.ai.* - /,
    );
  });

  it('listings name only available and opt-in capabilities', () => {
    const m = manifestWith([], { 'tool-count': { 'vscode-extension': 'unsupported' } });
    const { files } = buildDistribution(m, pkg);
    const listing = JSON.parse(files['distribution/extension/listing.json']!);
    for (const c of listing.capabilities) expect(['available', 'opt-in']).toContain(c.status);
    expect(listing.capabilities.map((c: { id: string }) => c.id)).not.toContain('tool-count');
    expect(files['distribution/extension/listing.md']).not.toMatch(
      /Detection benchmark|Capability discovery|Tool count/,
    );
  });
});

describe('channel validation', () => {
  const server = () =>
    JSON.parse(
      buildDistribution(everything, withNpm).files['distribution/mcp-registry/server.json']!,
    );

  it('rejects a registry description over 100 characters', () => {
    const s = { ...server(), description: 'x'.repeat(101) };
    expect(validateRegistryEntry(s).join('\n')).toMatch(/description/);
    expect(TAGLINE.length).toBeLessThanOrEqual(100);
  });

  it('rejects a package without a transport', () => {
    const s = server();
    delete s.packages[0].transport;
    expect(validateRegistryEntry(s).join('\n')).toMatch(/transport/);
  });

  it('rejects a name outside the GitHub namespace and a non-npmjs registry', () => {
    const s = { ...server(), name: 'com.example/mcp-watchdog' };
    s.packages[0].registryBaseUrl = 'https://npm.example.com';
    const errors = validateRegistryEntry(s).join('\n');
    expect(errors).toMatch(/io\.github/);
    expect(errors).toMatch(/registry\.npmjs\.org/);
  });

  it('rejects a Claude Code plugin name reserved for Anthropic', () => {
    const { errors } = buildDistribution(everything, { ...withNpm, name: 'claude-watchdog' });
    expect(errors.join('\n')).toMatch(/reserved/);
  });
});

describe('compareDistribution', () => {
  it('reports stale, missing and unexpected files', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dist-'));
    try {
      fs.mkdirSync(path.join(dir, 'distribution/vendor'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'distribution/a.md'), 'old\n');
      fs.writeFileSync(path.join(dir, 'distribution/extra.md'), 'x\n');
      fs.writeFileSync(path.join(dir, 'distribution/vendor/schema.json'), '{}');
      expect(
        compareDistribution(dir, { 'distribution/a.md': 'new\n', 'distribution/b.md': 'b\n' }),
      ).toEqual([
        'stale distribution/a.md',
        'missing distribution/b.md',
        'unexpected distribution/extra.md',
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
