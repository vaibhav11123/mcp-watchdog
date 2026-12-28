import { describe, expect, it } from 'vitest';
import type { CapabilityDefinition } from '../../../packages/core/src/capabilities/catalog';
import {
  deriveCapabilityManifest,
  serializeCapabilityManifest,
  type CapabilityFacts,
} from '../../../packages/core/src/capabilities/derive';
import { validateCapabilityManifest } from '../../../packages/core/src/capabilities/schema';
import { statusChanges } from '../../../scripts/capabilities';
import { baseFacts, health, npmPackage, setting } from './fixtures';

const npmHealth: CapabilityDefinition = {
  ...health,
  checks: { ...health.checks, 'npm-cli': health.checks['source-checkout']! },
};

function derive(catalog: CapabilityDefinition[], facts: CapabilityFacts = baseFacts()) {
  return deriveCapabilityManifest(facts, catalog, 'test');
}

function status(catalog: CapabilityDefinition[], id: string, env: string, facts = baseFacts()) {
  const { manifest } = derive(catalog, facts);
  const cap = manifest.capabilities.find((c) => c.id === id)!;
  return cap.environments[env as keyof typeof cap.environments];
}

describe('capability derivation: positive fixtures', () => {
  it('a contributed, registered, packaged command is available in the extension and the CLI', () => {
    const { manifest, errors } = derive([health]);
    expect(errors).toEqual([]);
    expect(validateCapabilityManifest(manifest)).toEqual([]);
    const cap = manifest.capabilities[0]!;
    expect(cap.environments['vscode-extension'].status).toBe('available');
    expect(cap.environments['source-checkout'].status).toBe('available');
    expect(cap.environments['vscode-extension'].evidence.every((e) => e.ok)).toBe(true);
  });

  it('a setting that is off by default makes the capability opt-in', () => {
    const s = status(
      [health, setting('count', 'mcpWatchdog.checkEmptyTools')],
      'count',
      'vscode-extension',
    );
    expect(s.status).toBe('opt-in');
    expect(s.reason).toContain('mcpWatchdog.checkEmptyTools');
  });

  it('an empty array or empty object default is off too', () => {
    const catalog = [
      health,
      setting('guard', 'mcpWatchdog.catalogGuard.enabledServers'),
      setting('auth', 'mcpWatchdog.perServer', { property: 'authProbe', gate: true }),
    ];
    expect(status(catalog, 'guard', 'vscode-extension').status).toBe('opt-in');
    expect(status(catalog, 'auth', 'vscode-extension').status).toBe('opt-in');
  });

  it('a setting that is on by default leaves it available', () => {
    const s = status(
      [health, setting('gate', 'mcpWatchdog.requireApproval')],
      'gate',
      'vscode-extension',
    );
    expect(s.status).toBe('available');
  });

  it('a setting tagged experimental makes it experimental', () => {
    const s = status([health, setting('shiny', 'mcpWatchdog.shiny')], 'shiny', 'vscode-extension');
    expect(s.status).toBe('experimental');
  });

  it('a runnable entry in shared source with no product command is experimental in a checkout', () => {
    const rec: CapabilityDefinition = {
      id: 'rec',
      name: 'Rec',
      description: 'Records.',
      surfaces: ['cli'],
      checks: {
        'source-checkout': [
          { kind: 'cli-command', name: 'record' },
          { kind: 'source-entry', path: 'packages/core/src/wiretap/proxyMain.ts' },
        ],
      },
    };
    const s = status([health, rec], 'rec', 'source-checkout');
    expect(s.status).toBe('experimental');
    expect(s.evidence).toContainEqual({
      check: 'cli-command-in-help',
      subject: 'record',
      ok: false,
    });
  });

  it('the product command wins over the source entry once the CLI lists it', () => {
    const rec: CapabilityDefinition = {
      id: 'rec',
      name: 'Rec',
      description: 'Records.',
      surfaces: ['cli'],
      checks: {
        'source-checkout': [
          { kind: 'cli-command', name: 'record' },
          { kind: 'source-entry', path: 'packages/core/src/wiretap/proxyMain.ts' },
        ],
      },
    };
    const facts = baseFacts();
    facts.cliHelp += '  node bin/mcp-watchdog.mjs record --log <file> -- <cmd>\n';
    expect(status([health, rec], 'rec', 'source-checkout', facts).status).toBe('available');
  });

  it('code that lives only under a research package is research-only', () => {
    const bench: CapabilityDefinition = {
      id: 'bench',
      name: 'Bench',
      description: 'Benchmarks.',
      surfaces: ['cli'],
      checks: {
        'source-checkout': [
          { kind: 'research', path: 'packages/detection-harness/src/cli.ts', npmScript: 'harness' },
        ],
      },
    };
    const { manifest, errors } = derive([health, bench]);
    expect(errors).toEqual([]);
    const envs = manifest.capabilities[1]!.environments;
    expect(envs['source-checkout'].status).toBe('research-only');
    expect(envs['vscode-extension'].status).toBe('unsupported');
  });

  it('absent environments and undeclared surfaces are unsupported with a reason', () => {
    const { manifest } = derive([health]);
    const envs = manifest.capabilities[0]!.environments;
    expect(envs['npm-cli'].status).toBe('unsupported');
    expect(envs['npm-cli'].reason).toContain('scripts/pack-cli.mjs');
    expect(envs['agent-skill'].reason).toContain('SKILL.md');
    expect(envs['mcp-adapter'].status).toBe('unsupported');
    const extOnly = status(
      [health, setting('count', 'mcpWatchdog.checkEmptyTools')],
      'count',
      'source-checkout',
    );
    expect(extOnly).toMatchObject({
      status: 'unsupported',
      reason: 'Not offered on this surface.',
    });
  });

  it('lists contributed commands, settings and CLI commands no capability checks', () => {
    const { manifest } = derive([health]);
    expect(manifest.unmapped.vscodeCommands).toEqual(['mcpWatchdog.refresh']);
    expect(manifest.unmapped.cliCommands).toEqual(['status']);
    expect(manifest.unmapped.vscodeSettings).toContain('mcpWatchdog.checkEmptyTools');
  });

  it('is deterministic', () => {
    expect(serializeCapabilityManifest(derive([health]).manifest)).toBe(
      serializeCapabilityManifest(derive([health]).manifest),
    );
  });
});

describe('capability derivation: negative fixtures', () => {
  it('a command claimed in package.json but missing from the bundled extension fails', () => {
    const facts = baseFacts();
    facts.extensionBundle!.registeredCommands = ['mcpWatchdog.refresh'];
    const { manifest, errors } = derive([health], facts);
    expect(errors).toContainEqual(expect.stringContaining('mcpWatchdog.showStatus is contributed'));
    const s = manifest.capabilities[0]!.environments['vscode-extension'];
    expect(s.status).toBe('unsupported');
    expect(s.reason).toContain('vscode-command-registered-in-bundle');
  });

  it('an extension bundle missing from the VSIX fails', () => {
    const facts = baseFacts();
    facts.vsix!.files = facts.vsix!.files.filter((f) => f !== 'dist/extension.js');
    expect(derive([health], facts).errors).toContainEqual(
      'package.json main dist/extension.js is not in the VSIX file list',
    );
  });

  it('a CLI command the help no longer lists turns the capability unsupported', () => {
    const facts = baseFacts();
    facts.cliHelp = 'usage:\n  node bin/mcp-watchdog.mjs [status]\n';
    const s = status([health], 'health', 'source-checkout', facts);
    expect(s).toMatchObject({
      status: 'unsupported',
      reason: 'Missing: cli-command-in-help doctor.',
    });
  });

  it('a module that exists but is not in the shipped bundle is unsupported, not available', () => {
    const report: CapabilityDefinition = {
      id: 'report',
      name: 'Report',
      description: 'Reports.',
      surfaces: ['extension'],
      checks: {
        'vscode-extension': [{ kind: 'bundle-module', path: 'packages/core/src/report/build.ts' }],
      },
    };
    const { errors, manifest } = derive([health, report]);
    expect(errors).toEqual([]);
    expect(manifest.capabilities[1]!.environments['vscode-extension'].status).toBe('unsupported');
  });

  it('a catalog path that does not exist fails', () => {
    const ghost: CapabilityDefinition = {
      ...health,
      id: 'ghost',
      checks: { 'vscode-extension': [{ kind: 'bundle-module', path: 'src/ghost.ts' }] },
    };
    expect(derive([health, ghost]).errors).toContainEqual(
      'ghost in vscode-extension: src/ghost.ts does not exist',
    );
  });

  it('research code inside a shipped bundle fails', () => {
    const facts = baseFacts();
    facts.cliBundle!.inputs.push('packages/reliability-bench/src/swarm/packet.ts');
    expect(derive([health], facts).errors).toContainEqual(
      'dist/cli.js bundles research code packages/reliability-bench/src/swarm/packet.ts',
    );
  });

  it('a research check pointing outside the research packages fails', () => {
    const bad: CapabilityDefinition = {
      ...health,
      id: 'bad',
      checks: { 'source-checkout': [{ kind: 'research', path: 'src/monitor.ts' }] },
    };
    expect(derive([health, bad]).errors).toContainEqual(
      'bad in source-checkout: src/monitor.ts is not under a research package',
    );
  });

  it('a setting read nowhere in the bundle is not available', () => {
    const facts = baseFacts();
    facts.extensionBundle!.mentions = [];
    expect(
      status(
        [health, setting('count', 'mcpWatchdog.checkEmptyTools')],
        'count',
        'vscode-extension',
        facts,
      ).status,
    ).toBe('unsupported');
  });

  it('the extension counts the CLI bundle only when the VSIX ships it', () => {
    const viaCli: CapabilityDefinition = {
      ...health,
      id: 'via-cli',
      checks: { 'vscode-extension': [{ kind: 'bundle-module', path: 'src/cli/main.ts' }] },
    };
    const facts = baseFacts();
    facts.existingPaths.push('src/cli/main.ts');
    const shipped = status([health, viaCli], 'via-cli', 'vscode-extension', facts);
    expect(shipped.status).toBe('available');
    expect(shipped.evidence[0]!.detail).toBe('dist/cli.js');

    facts.vsix!.files = facts.vsix!.files.filter((f) => f !== 'dist/cli.js');
    expect(status([health, viaCli], 'via-cli', 'vscode-extension', facts).status).toBe(
      'unsupported',
    );
  });

  it('an npm package whose bin is not packed fails', () => {
    const facts = baseFacts();
    facts.npmPackage = npmPackage({
      files: ['package.json', 'README.md'],
      bin: { 'mcp-watchdog': './bin/cli.js' },
    });
    const { errors, manifest } = derive([npmHealth], facts);
    expect(errors).toContainEqual('npm package bin bin/cli.js is not in the packed file list');
    expect(manifest.environments.find((e) => e.id === 'npm-cli')!.present).toBe(true);
  });

  it('a staged npm package that fails its content gate fails', () => {
    const facts = baseFacts();
    facts.npmPackage = npmPackage({ problems: ['not allowlisted: src/secret.ts'] });
    expect(derive([npmHealth], facts).errors).toContainEqual(
      'npm package content gate: not allowlisted: src/secret.ts',
    );
  });

  it('reads npm package statuses from the packed bin, not the source checkout', () => {
    const facts = baseFacts();
    facts.npmPackage = npmPackage({
      help: 'usage:\n  mcp-watchdog [--cwd <path>]\n      [status|fix]\n',
    });
    const s = status([npmHealth], 'health', 'npm-cli', facts);
    expect(s.status).toBe('unsupported');
    expect(s.reason).toBe('Missing: cli-command-in-help doctor.');
    expect(status([npmHealth], 'health', 'source-checkout', facts).status).toBe('available');
  });

  it('a module missing from the packed bundle is unsupported in the npm package', () => {
    const facts = baseFacts();
    facts.npmPackage = npmPackage({
      bundle: { ...npmPackage().bundle, inputs: ['src/cli/main.ts'] },
    });
    expect(status([npmHealth], 'health', 'npm-cli', facts).status).toBe('unsupported');
  });

  it('an npm package whose bin does not answer --help is not present', () => {
    const facts = baseFacts();
    facts.npmPackage = npmPackage({ help: null });
    const { manifest } = derive([npmHealth], facts);
    const env = manifest.environments.find((e) => e.id === 'npm-cli')!;
    expect(env.present).toBe(false);
    expect(env.evidence).toMatch(/did not answer --help/);
  });

  it('a healthy staged npm package makes its capabilities available', () => {
    const facts = baseFacts();
    facts.npmPackage = npmPackage();
    const { errors } = derive([npmHealth], facts);
    expect(errors).toEqual([]);
    expect(status([npmHealth], 'health', 'npm-cli', facts).status).toBe('available');
  });

  it('an agent skill needs both source and packed files', () => {
    const path = 'skills/mcp-watchdog/SKILL.md';
    const skill: CapabilityDefinition = {
      id: 'skill',
      name: 'Skill',
      description: 'Skill guidance.',
      surfaces: ['agent-skill'],
      checks: { 'agent-skill': [{ kind: 'skill-entry', path }] },
    };
    const facts = baseFacts();
    facts.existingPaths.push(path);
    facts.npmPackage = npmPackage();
    expect(status([npmHealth, skill], 'skill', 'agent-skill', facts).status).toBe('unsupported');
    facts.npmPackage.files.push(path);
    expect(derive([npmHealth, skill], facts).errors).toEqual([]);
    expect(status([npmHealth, skill], 'skill', 'agent-skill', facts).status).toBe('available');
  });

  it('a surface that exists with no capability checks fails', () => {
    const facts = baseFacts();
    facts.existingPaths.push('skills/mcp-watchdog/SKILL.md');
    expect(derive([health], facts).errors).toContainEqual(
      'agent-skill is present but no capability check covers it',
    );
  });

  it('a command check declared outside the extension fails', () => {
    const odd: CapabilityDefinition = {
      ...health,
      id: 'odd',
      checks: { 'source-checkout': [{ kind: 'vscode-command', id: 'mcpWatchdog.showStatus' }] },
    };
    expect(derive([health, odd]).errors).toContainEqual(
      'odd in source-checkout: vscode-command check outside the extension',
    );
  });

  it('a committed manifest that claims more than the artifacts back is reported as stale', () => {
    const committed = derive([health]).manifest;
    const facts = baseFacts();
    facts.cliHelp = 'usage:\n  node bin/mcp-watchdog.mjs [status|fix]\n';
    const fresh = derive([health], facts).manifest;
    expect(serializeCapabilityManifest(fresh)).not.toBe(serializeCapabilityManifest(committed));
    expect(statusChanges(committed, fresh)).toEqual([
      'health in source-checkout: available -> unsupported',
    ]);
  });
});
