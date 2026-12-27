import type { CapabilityDefinition } from '../../../packages/core/src/capabilities/catalog';
import type {
  CapabilityFacts,
  NpmPackageFacts,
} from '../../../packages/core/src/capabilities/derive';

/** A small, internally consistent install: one extension command, one CLI command. */
export function baseFacts(): CapabilityFacts {
  return {
    packageJson: {
      main: './dist/extension.js',
      bin: { 'mcp-watchdog': './bin/mcp-watchdog.mjs' },
      scripts: { harness: 'tsx packages/detection-harness/src/cli.ts' },
      commands: ['mcpWatchdog.showStatus', 'mcpWatchdog.refresh'],
      settings: {
        'mcpWatchdog.checkEmptyTools': { default: false },
        'mcpWatchdog.requireApproval': { default: true },
        'mcpWatchdog.catalogGuard.enabledServers': { default: [] },
        'mcpWatchdog.shiny': { default: true, tags: ['experimental'] },
        'mcpWatchdog.perServer': { default: {}, properties: ['authProbe', 'enabled'] },
      },
    },
    existingPaths: [
      'bin/mcp-watchdog.mjs',
      'src/monitor.ts',
      'src/trust.ts',
      'packages/core/src/wiretap/proxyMain.ts',
      'packages/detection-harness/src/cli.ts',
      'packages/core/src/report/build.ts',
    ],
    extensionBundle: {
      outfile: 'dist/extension.js',
      inputs: ['src/extension.ts', 'src/monitor.ts', 'src/trust.ts'],
      registeredCommands: ['mcpWatchdog.refresh', 'mcpWatchdog.showStatus'],
      mentions: [
        'authProbe',
        'catalogGuard.enabledServers',
        'checkEmptyTools',
        'requireApproval',
        'shiny',
      ],
    },
    cliBundle: {
      outfile: 'dist/cli.js',
      inputs: ['src/cli/main.ts', 'src/monitor.ts'],
      registeredCommands: [],
      mentions: [],
    },
    cliHelp: 'usage:\n  node bin/mcp-watchdog.mjs [--cwd <path>]\n      [doctor|status]\n',
    vsix: {
      lister: 'vsce ls',
      files: ['package.json', 'dist/extension.js', 'dist/cli.js', 'bin/mcp-watchdog.mjs'],
    },
    npmPackage: null,
  };
}

export const health: CapabilityDefinition = {
  id: 'health',
  name: 'Health',
  description: 'Checks servers.',
  surfaces: ['extension', 'cli'],
  checks: {
    'vscode-extension': [
      { kind: 'vscode-command', id: 'mcpWatchdog.showStatus' },
      { kind: 'bundle-module', path: 'src/monitor.ts' },
    ],
    'source-checkout': [
      { kind: 'cli-command', name: 'doctor' },
      { kind: 'bundle-module', path: 'src/monitor.ts' },
    ],
  },
};

export function setting(
  id: string,
  key: string,
  extra: { property?: string; gate?: boolean } = { gate: true },
): CapabilityDefinition {
  return {
    id,
    name: id,
    description: `${id}.`,
    surfaces: ['extension'],
    checks: { 'vscode-extension': [{ kind: 'vscode-setting', key, ...extra }] },
  };
}

/** A staged npm package that packs its bin and answers `--help` with the base CLI usage. */
export function npmPackage(overrides: Partial<NpmPackageFacts> = {}): NpmPackageFacts {
  return {
    lister: 'pack-cli stage + npm pack --dry-run --json',
    name: 'mcp-watchdog',
    files: ['LICENSE', 'README.md', 'bin/mcp-watchdog.mjs', 'dist/cli.js', 'package.json'],
    bin: { 'mcp-watchdog': 'bin/mcp-watchdog.mjs' },
    bundle: {
      outfile: 'packages/cli/dist/cli.js',
      inputs: ['src/cli/main.ts', 'src/monitor.ts'],
      registeredCommands: [],
      mentions: [],
    },
    help: 'usage:\n  mcp-watchdog [--cwd <path>]\n      [doctor|status]\n',
    problems: [],
    ...overrides,
  };
}
