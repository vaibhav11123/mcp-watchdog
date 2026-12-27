/**
 * Generates distribution/ from the capability manifest: listing text, release notes, registry
 * entries, install links and plugin manifests for every channel Watchdog can be found through.
 *
 *   npx tsx scripts/distribution.ts           # write distribution/
 *   npx tsx scripts/distribution.ts --check   # exit 1 if distribution/ is stale or invalid
 *
 * A channel is `ready` only when the manifest shows the product pieces it lists are present.
 * Otherwise it is recorded as `not-ready` with what it waits for, and no file is generated for
 * it. Nothing here publishes or submits anything.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import Ajv from 'ajv';
import {
  loadCapabilityManifest,
  type CapabilityManifest,
  type CapabilityStatus,
  type EnvironmentId,
} from '../packages/core/src/capabilities';

export const ROOT = path.resolve(__dirname, '..');
export const DISTRIBUTION_DIR = 'distribution';
export const DISTRIBUTION_SCHEMA_ID = 'mcp-watchdog/distribution/v1';
export const REGISTRY_SCHEMA_URL =
  'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json';
export const REGISTRY_SCHEMA_PATH = 'distribution/vendor/mcp-registry/server.schema.json';
export const AGENT_PLUGIN_SCHEMA_URL = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
export const GLAMA_SCHEMA_URL = 'https://glama.ai/mcp/schemas/server.json';

/** One line for listings with a length cap (the MCP Registry allows 100 characters). */
export const TAGLINE =
  'Finds why your MCP servers fail, shows the evidence, and checks that the fix worked.';
/** Arguments that start the MCP adapter from the CLI. The adapter slice owns this value. */
export const MCP_ADAPTER_ARGS = ['mcp'];

const SHIPPED: readonly CapabilityStatus[] = ['available', 'opt-in'];

export interface PackageIdentity {
  name: string;
  displayName: string;
  description: string;
  publisher: string;
  license: string;
  keywords: string[];
  categories: string[];
  repositoryUrl: string;
  homepage?: string;
  bugs?: string;
  /** The npm CLI package manifest as scripts/pack-cli.mjs stages it. */
  npm?: NpmManifest;
}

export interface NpmManifest {
  name: string;
  description: string;
  keywords?: string[];
  bin: Record<string, string>;
  engines?: Record<string, string>;
  mcpName?: string;
}

export interface ChannelContext {
  manifest: CapabilityManifest;
  pkg: PackageIdentity;
  owner: string;
  repo: string;
  registryName: string;
}

interface ChannelDefinition {
  id: string;
  name: string;
  sources: string[];
  /** Environments that must be present. */
  requires: EnvironmentId[];
  /** Capabilities that must be available or opt-in in a given environment. */
  requiresCapabilities?: Array<{ id: string; environment: EnvironmentId }>;
  /** What publishing through this channel needs; nothing here does it. */
  publication: string;
  generate(ctx: ChannelContext): Record<string, string>;
}

export interface ChannelRecord {
  id: string;
  name: string;
  status: 'ready' | 'not-ready';
  files: string[];
  missing: string[];
  reason?: string;
  sources: string[];
  publication: string;
}

export interface DistributionResult {
  files: Record<string, string>;
  channels: ChannelRecord[];
  errors: string[];
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

function shipped(manifest: CapabilityManifest, env: EnvironmentId) {
  return manifest.capabilities.filter((c) => SHIPPED.includes(c.environments[env].status));
}

/** The stdio launch of the MCP adapter through the npm package. */
export function adapterLaunch(ctx: ChannelContext): { command: string; args: string[] } {
  return { command: 'npx', args: ['-y', ctx.pkg.npm!.name, ...MCP_ADAPTER_ARGS] };
}

function capabilityLines(manifest: CapabilityManifest, env: EnvironmentId): string[] {
  return shipped(manifest, env).map((c) => {
    const s = c.environments[env];
    const note =
      s.status === 'opt-in'
        ? ` ${s.reason?.replace(/\b(mcpWatchdog(?:\.[\w<>]+)+)/g, '`$1`')}`
        : '';
    return `- **${c.name}.** ${c.description}${note}`;
  });
}

const EXTENSION_SOURCES = [
  'https://code.visualstudio.com/api/working-with-extensions/publishing-extension',
  'https://code.visualstudio.com/api/references/extension-manifest',
  'https://github.com/eclipse/openvsx/wiki/Publishing-Extensions',
];

export const CHANNELS: readonly ChannelDefinition[] = [
  {
    id: 'extension-listing',
    name: 'Open VSX and VS Marketplace listing',
    sources: EXTENSION_SOURCES,
    requires: ['vscode-extension'],
    publication:
      'The existing release workflow: a version tag (maintainer or release cadence) runs vsce and ovsx with the VSCE_PAT and OVSX_PAT repository secrets.',
    generate: ({ manifest, pkg }) => ({
      'distribution/extension/listing.json': json({
        extensionId: `${pkg.publisher}.${pkg.name}`,
        displayName: pkg.displayName,
        description: pkg.description,
        categories: pkg.categories,
        keywords: pkg.keywords,
        capabilities: shipped(manifest, 'vscode-extension').map((c) => ({
          id: c.id,
          name: c.name,
          description: c.description,
          status: c.environments['vscode-extension'].status,
        })),
      }),
      'distribution/extension/listing.md': [
        '## What MCP Watchdog does',
        '',
        ...capabilityLines(manifest, 'vscode-extension'),
        '',
      ].join('\n'),
    }),
  },
  {
    id: 'github-release',
    name: 'GitHub Releases',
    sources: [
      'https://docs.github.com/en/repositories/releasing-projects-on-github/about-releases',
      'https://docs.github.com/en/repositories/releasing-projects-on-github/automatically-generated-release-notes',
    ],
    requires: ['vscode-extension'],
    publication:
      'The existing release workflow: a version tag (maintainer or release cadence) creates the release with the VSIX attached.',
    generate: ({ manifest, pkg, owner, repo }) => {
      const cli = shipped(manifest, 'source-checkout');
      return {
        'distribution/github/release-notes.md': [
          `## ${pkg.displayName} {{version}}`,
          '',
          `Install from [Open VSX](https://open-vsx.org/extension/${pkg.publisher}/${pkg.name}) or the [VS Marketplace](https://marketplace.visualstudio.com/items?itemName=${pkg.publisher}.${pkg.name}), or download \`${pkg.name}-v{{version}}.vsix\` below and run **Extensions: Install from VSIX…**.`,
          '',
          '### In the extension',
          '',
          ...capabilityLines(manifest, 'vscode-extension'),
          '',
          ...(cli.length
            ? [
                '### In the terminal (from a source checkout)',
                '',
                ...capabilityLines(manifest, 'source-checkout'),
                '',
              ]
            : []),
          '### Changes',
          '',
          '{{changelog}}',
          '',
          `Full changelog: https://github.com/${owner}/${repo}/blob/v{{version}}/CHANGELOG.md`,
          '',
        ].join('\n'),
      };
    },
  },
  {
    id: 'npm',
    name: 'npm package',
    sources: [
      'https://docs.npmjs.com/cli/v11/configuring-npm/package-json',
      'https://docs.npmjs.com/generating-provenance-statements',
      'https://docs.npmjs.com/trusted-publishers',
    ],
    requires: ['npm-cli'],
    requiresCapabilities: [{ id: 'server-health', environment: 'npm-cli' }],
    publication:
      'Maintainer authorization to publish the package `npm run pack:cli` stages under its npm name, with npm trusted publishing (OIDC) set up on npmjs.com for this repository.',
    generate: ({ manifest, pkg }) => {
      const npm = pkg.npm!;
      return {
        'distribution/npm/package-fields.json': json({
          name: npm.name,
          description: npm.description,
          keywords: npm.keywords ?? [],
          bin: npm.bin,
          engines: npm.engines,
          ...(npm.mcpName ? { mcpName: npm.mcpName } : {}),
        }),
        'distribution/npm/capabilities.md': [
          '## What the mcp-watchdog CLI does',
          '',
          ...capabilityLines(manifest, 'npm-cli'),
          '',
        ].join('\n'),
      };
    },
  },
  {
    id: 'mcp-registry',
    name: 'Official MCP Registry',
    sources: [
      'https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/server-json/generic-server-json.md',
      'https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/server-json/official-registry-requirements.md',
      'https://github.com/modelcontextprotocol/registry/blob/main/docs/modelcontextprotocol-io/package-types.mdx',
      REGISTRY_SCHEMA_URL,
    ],
    requires: ['mcp-adapter', 'npm-cli'],
    publication:
      'Maintainer authorization; the npm package published first with a matching mcpName; mcp-publisher login with GitHub for the io.github namespace, then mcp-publisher publish.',
    generate: (ctx) => ({
      'distribution/mcp-registry/server.json': json({
        $schema: REGISTRY_SCHEMA_URL,
        name: ctx.registryName,
        title: ctx.pkg.displayName,
        description: TAGLINE,
        repository: { url: ctx.pkg.repositoryUrl, source: 'github' },
        websiteUrl: ctx.pkg.homepage,
        version: '{{version}}',
        packages: [
          {
            registryType: 'npm',
            identifier: ctx.pkg.npm!.name,
            version: '{{version}}',
            transport: { type: 'stdio' },
            packageArguments: MCP_ADAPTER_ARGS.map((value) => ({ type: 'positional', value })),
          },
        ],
      }),
    }),
  },
  {
    id: 'cursor',
    name: 'Cursor one-click MCP install',
    sources: ['https://cursor.com/docs/context/mcp/install-links'],
    requires: ['mcp-adapter', 'npm-cli'],
    publication: 'Nothing beyond the npm release: add the link to the README after it.',
    generate: (ctx) => {
      const config = adapterLaunch(ctx);
      const encoded = Buffer.from(JSON.stringify(config)).toString('base64');
      const link = `cursor://anysphere.cursor-deeplink/mcp/install?name=${encodeURIComponent(ctx.pkg.name)}&config=${encodeURIComponent(encoded)}`;
      return {
        'distribution/cursor/install-link.json': json({ name: ctx.pkg.name, config, link }),
      };
    },
  },
  {
    id: 'vscode-mcp',
    name: 'VS Code MCP install link',
    sources: ['https://code.visualstudio.com/api/extension-guides/ai/mcp'],
    requires: ['mcp-adapter', 'npm-cli'],
    publication:
      'Nothing beyond the npm release; the by-name link also needs the MCP Registry entry.',
    generate: (ctx) => {
      const config = { name: ctx.pkg.name, ...adapterLaunch(ctx) };
      const link = `vscode:mcp/install?${encodeURIComponent(JSON.stringify(config))}`;
      const byName = `vscode:mcp/by-name/${ctx.registryName}`;
      return {
        'distribution/vscode-mcp/install-link.json': json({
          config,
          link,
          webLink: `https://vscode.dev/redirect?url=${encodeURIComponent(link)}`,
          byNameLink: byName,
        }),
      };
    },
  },
  {
    id: 'claude-code',
    name: 'Claude Code plugin',
    sources: [
      'https://code.claude.com/docs/en/plugins-reference',
      'https://code.claude.com/docs/en/plugin-marketplaces',
    ],
    requires: ['agent-skill'],
    publication:
      'Maintainer authorization to add a plugin marketplace entry (a .claude-plugin/marketplace.json in this repository) or to submit to Anthropic’s directory.',
    generate: (ctx) => {
      const { pkg, manifest } = ctx;
      const adapter = manifest.environments.find((e) => e.id === 'mcp-adapter')?.present && pkg.npm;
      return {
        'distribution/claude-code/.claude-plugin/plugin.json': json({
          name: pkg.name,
          displayName: pkg.displayName,
          version: '{{version}}',
          description: TAGLINE,
          author: { name: pkg.publisher },
          homepage: pkg.homepage,
          repository: pkg.repositoryUrl,
          license: pkg.license,
          keywords: pkg.keywords,
          ...(adapter ? { mcpServers: { [pkg.name]: adapterLaunch(ctx) } } : {}),
        }),
      };
    },
  },
  {
    id: 'codex',
    name: 'Codex plugin (Agent Plugins format)',
    sources: [
      'https://developers.openai.com/plugins/build/plugins',
      'https://developers.openai.com/plugins/build/skills',
      'https://developers.openai.com/plugins/deploy/submission',
    ],
    requires: ['agent-skill'],
    publication:
      'Maintainer authorization to add the plugin to a marketplace or to submit it through the OpenAI plugin dashboard.',
    generate: ({ pkg }) => ({
      'distribution/codex/plugin.json': json({
        $schema: AGENT_PLUGIN_SCHEMA_URL,
        name: pkg.name,
        version: '{{version}}',
        description: TAGLINE,
        author: { name: pkg.publisher },
        homepage: pkg.homepage,
        repository: pkg.repositoryUrl,
        license: pkg.license,
        keywords: pkg.keywords,
      }),
    }),
  },
  {
    id: 'glama',
    name: 'Glama MCP server directory',
    sources: ['https://glama.ai/mcp/faq', 'https://glama.ai/blog/2025-07-08-what-is-glamajson'],
    requires: ['mcp-adapter', 'npm-cli'],
    publication:
      'Maintainer authorization to submit the repository on glama.ai and claim the listing with GitHub; glama.json goes in the repository root.',
    generate: ({ owner }) => ({
      'distribution/glama/glama.json': json({ $schema: GLAMA_SCHEMA_URL, maintainers: [owner] }),
    }),
  },
  {
    id: 'awesome-mcp-servers',
    name: 'awesome-mcp-servers list entry',
    sources: [
      'https://github.com/punkpeye/awesome-mcp-servers/blob/main/CONTRIBUTING.md',
      'https://github.com/punkpeye/awesome-mcp-servers#legend',
    ],
    requires: ['mcp-adapter', 'npm-cli'],
    publication:
      'Maintainer authorization to open a pull request upstream; the list requires a Glama listing backlink first.',
    generate: ({ owner, repo }) => ({
      'distribution/awesome-mcp-servers/entry.md': `- [${owner}/${repo}](https://github.com/${owner}/${repo}) [![${owner}/${repo} MCP server](https://glama.ai/mcp/servers/${owner}/${repo}/badges/score.svg)](https://glama.ai/mcp/servers/${owner}/${repo}) 📇 🏠 🍎 🪟 🐧 - ${TAGLINE}\n`,
    }),
  },
];

function envName(manifest: CapabilityManifest, id: EnvironmentId): string {
  return manifest.environments.find((e) => e.id === id)?.name ?? id;
}

/** Derive every channel's readiness and, for ready channels, its files. Pure. */
export function buildDistribution(
  manifest: CapabilityManifest,
  pkg: PackageIdentity,
  channels: readonly ChannelDefinition[] = CHANNELS,
): DistributionResult {
  const errors: string[] = [];
  const m = /github\.com\/([^/]+)\/([^/.]+)/.exec(pkg.repositoryUrl);
  if (!m) errors.push(`repository ${pkg.repositoryUrl} is not a GitHub URL`);
  const owner = m?.[1] ?? 'unknown';
  const repo = m?.[2] ?? 'unknown';
  const ctx: ChannelContext = {
    manifest,
    pkg,
    owner,
    repo,
    registryName: `io.github.${owner}/${repo}`,
  };

  const files: Record<string, string> = {};
  const records: ChannelRecord[] = [];
  for (const ch of channels) {
    const missing: string[] = [];
    const why: string[] = [];
    for (const env of ch.requires) {
      const e = manifest.environments.find((x) => x.id === env);
      if (!e?.present) {
        missing.push(`environment:${env}`);
        why.push(e?.evidence ?? `${env} is unknown`);
      }
    }
    for (const req of ch.requiresCapabilities ?? []) {
      const cap = manifest.capabilities.find((c) => c.id === req.id);
      const status = cap?.environments[req.environment].status;
      if (!status || !SHIPPED.includes(status)) {
        missing.push(`capability:${req.id}@${req.environment}`);
        if (missing.includes(`environment:${req.environment}`)) continue;
        why.push(
          `${cap?.name ?? req.id} is ${status ?? 'not in the manifest'} in the ${envName(manifest, req.environment)}.`,
        );
      }
    }
    if (missing.length === 0 && ch.requires.includes('npm-cli') && !pkg.npm) {
      errors.push(`${ch.id}: the npm environment is present but scripts/pack-cli.mjs was not read`);
      missing.push('npm-manifest');
      why.push('The npm package manifest could not be read.');
    }
    const ready = missing.length === 0;
    const out = ready ? ch.generate(ctx) : {};
    for (const [file, content] of Object.entries(out)) {
      if (!file.startsWith(`${DISTRIBUTION_DIR}/`))
        errors.push(`${ch.id}: ${file} is outside distribution/`);
      files[file] = content;
    }
    records.push({
      id: ch.id,
      name: ch.name,
      status: ready ? 'ready' : 'not-ready',
      files: Object.keys(out).sort(),
      missing: [...new Set(missing)],
      ...(ready ? {} : { reason: `Waits for: ${[...new Set(why)].join(' ')}` }),
      sources: ch.sources,
      publication: ch.publication,
    });
  }

  files[`${DISTRIBUTION_DIR}/channels.json`] = json({
    schema: DISTRIBUTION_SCHEMA_ID,
    generator: 'scripts/distribution.ts',
    capabilitySchema: manifest.schema,
    channels: records,
  });
  files[`${DISTRIBUTION_DIR}/README.md`] = readme(records);
  errors.push(...validateDistribution(files, ctx));
  return { files, channels: records, errors };
}

function readme(records: ChannelRecord[]): string {
  const rows = records.map((r) => {
    const where = r.files.length
      ? r.files.map((f) => `\`${f.slice(DISTRIBUTION_DIR.length + 1)}\``).join(', ')
      : '—';
    const waits = r.status === 'ready' ? '—' : r.missing.map((m) => `\`${m}\``).join(', ');
    return `| ${r.name} | ${r.status} | ${where} | ${waits} |`;
  });
  return [
    '# Distribution metadata',
    '',
    'Generated by `npm run distribution` from the capability manifest',
    '(`packages/core/src/capabilities/capabilities.json`). Do not edit by hand;',
    '`npm run distribution:check` fails when these files are stale.',
    '',
    'Each channel gets files only when the product pieces it lists are present. `channels.json`',
    'records, per channel, the official format sources, what it waits for, and what publishing',
    'needs. `{{version}}` and `{{changelog}}` are filled in at release time.',
    '',
    '| Channel | Status | Files | Waits for |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    '`vendor/mcp-registry/` holds the official MCP Registry `server.json` schema (2025-12-11) used to',
    'validate the registry entry, with its Apache-2.0 license.',
    '',
  ].join('\n');
}

let registryValidator: ReturnType<Ajv['compile']> | undefined;

/** Validates the official MCP Registry entry against the vendored server.json schema. */
export function validateRegistryEntry(entry: unknown, version = '1.0.0'): string[] {
  if (!registryValidator) {
    const ajv = new Ajv({ strict: false, allErrors: true });
    ajv.addFormat('uri', (s: string) => {
      try {
        new URL(s);
        return true;
      } catch {
        return false;
      }
    });
    const schema = JSON.parse(fs.readFileSync(path.join(ROOT, REGISTRY_SCHEMA_PATH), 'utf8'));
    registryValidator = ajv.compile(schema);
  }
  const concrete = JSON.parse(JSON.stringify(entry).replaceAll('{{version}}', version));
  const errors: string[] = [];
  if (!registryValidator(concrete)) {
    for (const e of registryValidator.errors ?? []) {
      errors.push(`server.json ${e.instancePath || '/'} ${e.message ?? 'is invalid'}`);
    }
  }
  const e = concrete as {
    name?: string;
    packages?: Array<{ registryType?: string; registryBaseUrl?: string }>;
  };
  for (const p of e.packages ?? []) {
    if (
      p.registryType === 'npm' &&
      p.registryBaseUrl &&
      p.registryBaseUrl !== 'https://registry.npmjs.org'
    ) {
      errors.push(
        'server.json: the official registry accepts npm packages from registry.npmjs.org only',
      );
    }
  }
  if (e.name && !/^io\.github\.[^/]+\/[^/]+$/.test(e.name)) {
    errors.push('server.json: name must use the io.github.<owner>/ namespace for GitHub login');
  }
  return errors;
}

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Checks each generated file against its channel's documented rules. */
export function validateDistribution(files: Record<string, string>, ctx: ChannelContext): string[] {
  const errors: string[] = [];
  const parsed = (file: string): Record<string, unknown> | null => {
    if (!(file in files)) return null;
    try {
      return JSON.parse(files[file]!) as Record<string, unknown>;
    } catch {
      errors.push(`${file} is not valid JSON`);
      return null;
    }
  };
  for (const file of Object.keys(files)) if (file.endsWith('.json')) parsed(file);

  const server = parsed('distribution/mcp-registry/server.json');
  if (server) errors.push(...validateRegistryEntry(server));

  const npm = parsed('distribution/npm/package-fields.json');
  if (server && npm?.mcpName !== server.name) {
    errors.push(
      `the npm package needs "mcpName": "${String(server.name)}" (scripts/pack-cli.mjs) for the MCP Registry to accept it`,
    );
  }

  const claude = parsed('distribution/claude-code/.claude-plugin/plugin.json');
  if (claude) {
    const name = String(claude.name ?? '').toLowerCase();
    if (!KEBAB.test(name)) errors.push('Claude Code plugin name must be kebab-case');
    if (
      /^(claude|anthropic|anthropics|cc-plugin)-/.test(name) ||
      ['claude', 'anthropic', 'anthropics', 'claude-code', 'claude-mods'].includes(name)
    ) {
      errors.push('Claude Code plugin name is reserved for Anthropic plugins');
    }
    for (const field of ['version', 'description', 'author'] as const) {
      if (!claude[field]) errors.push(`Claude Code plugin.json is missing ${field}`);
    }
  }

  const codex = parsed('distribution/codex/plugin.json');
  if (codex) {
    if (codex.$schema !== AGENT_PLUGIN_SCHEMA_URL) {
      errors.push('Codex plugin.json needs the Agent Plugins $schema');
    }
    if (!KEBAB.test(String(codex.name ?? ''))) errors.push('Codex plugin name must be kebab-case');
    for (const field of ['version', 'description'] as const) {
      if (!codex[field]) errors.push(`Codex plugin.json is missing ${field}`);
    }
  }

  const glama = parsed('distribution/glama/glama.json');
  if (
    glama &&
    (glama.$schema !== GLAMA_SCHEMA_URL ||
      !Array.isArray(glama.maintainers) ||
      glama.maintainers.length === 0)
  ) {
    errors.push('glama.json needs the Glama $schema and at least one maintainer');
  }

  const cursor = parsed('distribution/cursor/install-link.json');
  if (cursor) {
    const url = new URL(String(cursor.link));
    const decoded = JSON.parse(
      Buffer.from(url.searchParams.get('config') ?? '', 'base64').toString('utf8'),
    );
    if (url.protocol !== 'cursor:' || JSON.stringify(decoded) !== JSON.stringify(cursor.config)) {
      errors.push('Cursor install link does not decode to its config');
    }
  }

  const vscode = parsed('distribution/vscode-mcp/install-link.json');
  if (vscode) {
    const link = String(vscode.link);
    const prefix = 'vscode:mcp/install?';
    if (
      !link.startsWith(prefix) ||
      JSON.stringify(JSON.parse(decodeURIComponent(link.slice(prefix.length)))) !==
        JSON.stringify(vscode.config)
    ) {
      errors.push('VS Code install link does not decode to its config');
    }
  }

  if (TAGLINE.length > 100) errors.push('tagline is over the MCP Registry 100-character limit');
  if (ctx.pkg.displayName.length > 100) errors.push('display name is over 100 characters');
  return errors;
}

interface RootPackageJson {
  name: string;
  displayName: string;
  description: string;
  publisher: string;
  license: string;
  keywords?: string[];
  categories?: string[];
  repository?: { url?: string } | string;
  homepage?: string;
  bugs?: { url?: string };
}

/** Root package.json identity, plus the npm manifest scripts/pack-cli.mjs would stage. */
export async function readPackageIdentity(root: string = ROOT): Promise<PackageIdentity> {
  const pkg = JSON.parse(
    fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
  ) as RootPackageJson;
  const repositoryUrl = (
    typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository?.url ?? '')
  )
    .replace(/^git\+/, '')
    .replace(/\.git$/, '');
  const stager = path.join(root, 'scripts/pack-cli.mjs');
  let npm: NpmManifest | undefined;
  if (fs.existsSync(stager)) {
    const mod = (await import(pathToFileURL(stager).href)) as {
      cliManifest(rootPkg: unknown): NpmManifest;
    };
    npm = mod.cliManifest(pkg);
  }
  return {
    name: pkg.name,
    displayName: pkg.displayName,
    description: pkg.description,
    publisher: pkg.publisher,
    license: pkg.license,
    keywords: pkg.keywords ?? [],
    categories: pkg.categories ?? [],
    repositoryUrl,
    homepage: pkg.homepage,
    bugs: pkg.bugs?.url,
    npm,
  };
}

/** Generated files under distribution/, excluding the vendored schema. */
export function listGenerated(root: string = ROOT): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (rel === `${DISTRIBUTION_DIR}/vendor`) continue;
      if (entry.isDirectory()) walk(rel);
      else out.push(rel);
    }
  };
  if (fs.existsSync(path.join(root, DISTRIBUTION_DIR))) walk(DISTRIBUTION_DIR);
  return out.sort();
}

/** Stale, missing or unexpected files, compared with what the manifest generates now. */
export function compareDistribution(root: string, files: Record<string, string>): string[] {
  const problems: string[] = [];
  const existing = new Set(listGenerated(root));
  for (const [file, content] of Object.entries(files)) {
    if (!existing.has(file)) problems.push(`missing ${file}`);
    else if (fs.readFileSync(path.join(root, file), 'utf8') !== content)
      problems.push(`stale ${file}`);
    existing.delete(file);
  }
  for (const extra of existing) problems.push(`unexpected ${extra}`);
  return problems;
}

async function main(argv: string[]): Promise<number> {
  const manifest = loadCapabilityManifest(
    JSON.parse(
      fs.readFileSync(path.join(ROOT, 'packages/core/src/capabilities/capabilities.json'), 'utf8'),
    ),
  );
  const { files, channels, errors } = buildDistribution(manifest, await readPackageIdentity(ROOT));
  if (errors.length > 0) {
    process.stderr.write(`Distribution metadata is invalid:\n- ${errors.join('\n- ')}\n`);
    return 1;
  }
  if (argv.includes('--check')) {
    const problems = compareDistribution(ROOT, files);
    if (problems.length > 0) {
      process.stderr.write(
        `distribution/ is stale. Run: npm run distribution\n- ${problems.join('\n- ')}\n`,
      );
      return 1;
    }
    process.stdout.write('distribution/ is up to date.\n');
    return 0;
  }
  for (const stale of listGenerated(ROOT)) {
    if (!(stale in files)) fs.rmSync(path.join(ROOT, stale));
  }
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(ROOT, file)), { recursive: true });
    fs.writeFileSync(path.join(ROOT, file), content);
  }
  const ready = channels.filter((c) => c.status === 'ready').map((c) => c.id);
  process.stdout.write(
    `Wrote ${DISTRIBUTION_DIR}/: ${channels.length} channels, ready: ${ready.join(', ') || 'none'}\n`,
  );
  return 0;
}

if (/distribution\.ts$/.test((process.argv[1] ?? '').replace(/\\/g, '/'))) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
