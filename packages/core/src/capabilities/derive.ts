import { CAPABILITY_CATALOG, type CapabilityDefinition, type Probe } from './catalog';
import { listedCliCommands } from './cliHelp';
import {
  CAPABILITY_SCHEMA_ID,
  CAPABILITY_STATUSES,
  type CapabilityEntry,
  type CapabilityManifest,
  type EnvironmentEntry,
  type EnvironmentId,
  type EnvironmentStatus,
  type EvidenceItem,
} from './schema';

export const NPM_PACKAGE_STAGER = 'scripts/pack-cli.mjs';
export const AGENT_SKILL_ENTRY = 'skills/mcp-watchdog/SKILL.md';
export const MCP_ADAPTER_DIR = 'src/agent';
const RESEARCH_ROOT = /^packages\/(reliability-bench|detection-harness)\//;

export interface SettingFacts {
  default?: unknown;
  tags?: string[];
  /** Property names of an object setting's per-entry schema (`additionalProperties.properties`). */
  properties?: string[];
}

/** One shipped esbuild bundle, rebuilt with the options its package.json script uses. */
export interface BundleFacts {
  outfile: string;
  /** Source files esbuild reports as inputs, repo-relative with forward slashes. */
  inputs: string[];
  /** Command ids passed to `registerCommand` in the bundled output. */
  registeredCommands: string[];
  /** Setting keys (relative to `mcpWatchdog.`) and property names the bundled output mentions. */
  mentions: string[];
}

/** Everything the derivation reads. The generator collects it; tests build it by hand. */
export interface CapabilityFacts {
  packageJson: {
    main?: string;
    bin: Record<string, string>;
    scripts: Record<string, string>;
    commands: string[];
    settings: Record<string, SettingFacts>;
  };
  /** Repo-relative paths that exist, out of every path the catalog and environments name. */
  existingPaths: string[];
  extensionBundle: BundleFacts | null;
  cliBundle: BundleFacts | null;
  /** Output of the built CLI's `--help`. */
  cliHelp: string | null;
  /** VSIX file list from `vsce ls`. */
  vsix: { lister: string; files: string[] } | null;
  /** The npm CLI package as its stager builds it: packed files, `bin`, bundle and `--help`. */
  npmPackage: NpmPackageFacts | null;
}

export interface NpmPackageFacts {
  lister: string;
  name: string;
  /** File list from `npm pack --dry-run --json` of the staged package. */
  files: string[];
  bin: Record<string, string>;
  bundle: BundleFacts;
  /** Output of the staged package's bin with `--help`. */
  help: string | null;
  /** Content-gate violations the stager reports (unallowlisted or missing files, unbundled imports). */
  problems: string[];
}

export interface DeriveResult {
  manifest: CapabilityManifest;
  /** Contradictions: something is claimed that the artifacts do not back. Any error fails. */
  errors: string[];
}

const PRODUCT_KINDS = new Set<Probe['kind']>([
  'vscode-command',
  'vscode-setting',
  'bundle-module',
  'cli-command',
  'skill-entry',
]);

const stripDot = (p: string): string => p.replace(/^\.\//, '');
const relKey = (key: string): string => key.replace(/^mcpWatchdog\./, '');

/** Off by default: false, 0, empty string, empty array, empty object, or no default. */
function isOffByDefault(value: unknown): boolean {
  if (value === undefined || value === null || value === false || value === 0 || value === '') {
    return true;
  }
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') return Object.keys(value).length === 0;
  return false;
}

/** Every repo path the catalog and the environment checks refer to. */
export function referencedPaths(catalog: readonly CapabilityDefinition[]): string[] {
  const paths = new Set<string>([AGENT_SKILL_ENTRY, MCP_ADAPTER_DIR, NPM_PACKAGE_STAGER]);
  for (const cap of catalog) {
    for (const probes of Object.values(cap.checks)) {
      for (const p of probes ?? []) {
        if (
          p.kind === 'bundle-module' ||
          p.kind === 'source-entry' ||
          p.kind === 'research' ||
          p.kind === 'skill-entry'
        ) {
          paths.add(p.path);
        }
      }
    }
  }
  return [...paths].sort();
}

/** Strings the collector should look for in the bundled extension. */
export function mentionCandidates(
  catalog: readonly CapabilityDefinition[],
  settingKeys: readonly string[],
): string[] {
  const out = new Set<string>(settingKeys.map(relKey));
  for (const cap of catalog) {
    for (const probes of Object.values(cap.checks)) {
      for (const p of probes ?? []) {
        if (p.kind === 'vscode-setting') {
          out.add(relKey(p.key));
          if (p.property) out.add(p.property);
        }
      }
    }
  }
  return [...out].sort();
}

function environmentEntries(facts: CapabilityFacts, errors: string[]): EnvironmentEntry[] {
  const exists = new Set(facts.existingPaths);
  const pkg = facts.packageJson;
  const entries: EnvironmentEntry[] = [];

  const main = pkg.main ? stripDot(pkg.main) : undefined;
  if (facts.vsix && facts.extensionBundle && main) {
    if (!facts.vsix.files.includes(main)) {
      errors.push(`package.json main ${main} is not in the VSIX file list`);
    }
    entries.push({
      id: 'vscode-extension',
      surface: 'extension',
      name: 'VS Code / Open VSX extension',
      present: true,
      evidence: `${facts.vsix.lister} lists ${facts.vsix.files.length} files, including ${main}`,
      artifact: { lister: facts.vsix.lister, files: [...facts.vsix.files].sort() },
    });
  } else {
    entries.push({
      id: 'vscode-extension',
      surface: 'extension',
      name: 'VS Code / Open VSX extension',
      present: false,
      evidence: 'No VSIX file list or extension bundle was available to the generator.',
    });
  }

  const binTargets = Object.values(pkg.bin).map(stripDot);
  const binOk = binTargets.length > 0 && binTargets.every((b) => exists.has(b));
  if (binOk && facts.cliBundle && facts.cliHelp !== null) {
    entries.push({
      id: 'source-checkout',
      surface: 'cli',
      name: 'Source checkout (clone, npm ci, npm run build)',
      present: true,
      evidence: `bin ${binTargets.join(', ')} loads ${facts.cliBundle.outfile}; --help ran`,
    });
  } else {
    entries.push({
      id: 'source-checkout',
      surface: 'cli',
      name: 'Source checkout (clone, npm ci, npm run build)',
      present: false,
      evidence: 'No CLI bin, CLI bundle or CLI help output was available to the generator.',
    });
  }

  const npm = facts.npmPackage;
  if (npm) {
    const packed = new Set(npm.files);
    const bins = Object.values(npm.bin).map(stripDot);
    for (const b of bins) {
      if (!packed.has(b)) errors.push(`npm package bin ${b} is not in the packed file list`);
    }
    for (const p of npm.problems) errors.push(`npm package content gate: ${p}`);
    if (bins.length === 0) errors.push('npm package declares no bin');
  }
  if (npm && npm.help !== null) {
    entries.push({
      id: 'npm-cli',
      surface: 'cli',
      name: 'npm package',
      present: true,
      evidence: `${npm.lister} lists ${npm.files.length} files for ${npm.name}; the packed bin ran --help`,
      artifact: { lister: npm.lister, files: [...npm.files].sort() },
    });
  } else {
    entries.push({
      id: 'npm-cli',
      surface: 'cli',
      name: 'npm package',
      present: false,
      evidence: npm
        ? `The staged npm package ${npm.name} did not answer --help.`
        : `There is no npm package for the CLI in this repository yet (${NPM_PACKAGE_STAGER}).`,
    });
  }

  entries.push({
    id: 'agent-skill',
    surface: 'agent-skill',
    name: 'Agent Skill',
    present: exists.has(AGENT_SKILL_ENTRY),
    evidence: exists.has(AGENT_SKILL_ENTRY)
      ? `${AGENT_SKILL_ENTRY} exists`
      : `There is no Agent Skill in this repository yet (${AGENT_SKILL_ENTRY}).`,
  });
  entries.push({
    id: 'mcp-adapter',
    surface: 'mcp-adapter',
    name: 'MCP server adapter',
    present: exists.has(MCP_ADAPTER_DIR),
    evidence: exists.has(MCP_ADAPTER_DIR)
      ? `${MCP_ADAPTER_DIR}/ exists`
      : `There is no MCP adapter in this repository yet (${MCP_ADAPTER_DIR}/).`,
  });
  return entries;
}

interface ProbeOutcome {
  evidence: EvidenceItem[];
  ok: boolean;
  gateOff?: string;
  experimentalTag?: string;
}

function evaluate(
  probe: Probe,
  env: EnvironmentId,
  facts: CapabilityFacts,
  cliCommands: ReadonlySet<string>,
  errors: string[],
  capId: string,
): ProbeOutcome {
  const exists = new Set(facts.existingPaths);
  const bundle =
    env === 'vscode-extension'
      ? facts.extensionBundle
      : env === 'npm-cli'
        ? (facts.npmPackage?.bundle ?? null)
        : facts.cliBundle;
  const where = `${capId} in ${env}`;
  switch (probe.kind) {
    case 'vscode-command': {
      if (env !== 'vscode-extension')
        errors.push(`${where}: vscode-command check outside the extension`);
      const contributed = facts.packageJson.commands.includes(probe.id);
      const registered = facts.extensionBundle?.registeredCommands.includes(probe.id) ?? false;
      return {
        ok: contributed && registered,
        evidence: [
          { check: 'vscode-command-contributed', subject: probe.id, ok: contributed },
          { check: 'vscode-command-registered-in-bundle', subject: probe.id, ok: registered },
        ],
      };
    }
    case 'vscode-setting': {
      if (env !== 'vscode-extension')
        errors.push(`${where}: vscode-setting check outside the extension`);
      const setting = facts.packageJson.settings[probe.key];
      const subject = probe.property ? `${probe.key}.<server>.${probe.property}` : probe.key;
      const contributed =
        setting !== undefined &&
        (probe.property === undefined || (setting.properties ?? []).includes(probe.property));
      const mention = probe.property ?? relKey(probe.key);
      const read = facts.extensionBundle?.mentions.includes(mention) ?? false;
      const evidence: EvidenceItem[] = [
        { check: 'vscode-setting-contributed', subject, ok: contributed },
        { check: 'vscode-setting-read-in-bundle', subject: mention, ok: read },
      ];
      const out: ProbeOutcome = { ok: contributed && read, evidence };
      if (setting && probe.gate) {
        const off = isOffByDefault(setting.default);
        evidence.push({
          check: 'vscode-setting-default',
          subject: probe.key,
          ok: true,
          detail: off ? 'off by default' : 'on by default',
        });
        if (off) out.gateOff = subject;
      }
      const tag = (setting?.tags ?? []).find((t) => t === 'experimental' || t === 'preview');
      if (tag) {
        evidence.push({ check: 'vscode-setting-tag', subject: probe.key, ok: true, detail: tag });
        out.experimentalTag = probe.key;
      }
      return out;
    }
    case 'bundle-module': {
      if (!exists.has(probe.path)) errors.push(`${where}: ${probe.path} does not exist`);
      const shipped = [bundle];
      if (env === 'vscode-extension' && facts.cliBundle) {
        if (facts.vsix?.files.includes(stripDot(facts.cliBundle.outfile))) {
          shipped.push(facts.cliBundle);
        }
      }
      const found = shipped.find((b) => b?.inputs.includes(probe.path));
      return {
        ok: found !== undefined,
        evidence: [
          {
            check: 'module-in-bundle',
            subject: probe.path,
            ok: found !== undefined,
            detail: (found ?? bundle)?.outfile,
          },
        ],
      };
    }
    case 'cli-command': {
      if (env === 'vscode-extension') errors.push(`${where}: cli-command check in the extension`);
      const listed = cliCommands.has(probe.name);
      return {
        ok: listed,
        evidence: [{ check: 'cli-command-in-help', subject: probe.name, ok: listed }],
      };
    }
    case 'skill-entry': {
      if (env !== 'agent-skill') errors.push(`${where}: skill-entry check outside Agent Skill`);
      const source = exists.has(probe.path);
      const packed = facts.npmPackage?.files.includes(probe.path) ?? false;
      return {
        ok: source && packed,
        evidence: [
          { check: 'skill-file-exists', subject: probe.path, ok: source },
          { check: 'skill-file-in-npm-package', subject: probe.path, ok: packed },
        ],
      };
    }
    case 'source-entry': {
      if (env !== 'source-checkout') errors.push(`${where}: source-entry check outside a checkout`);
      if (RESEARCH_ROOT.test(probe.path)) {
        errors.push(`${where}: ${probe.path} is research code, not a source entry`);
      }
      const ok = exists.has(probe.path);
      if (!ok) errors.push(`${where}: ${probe.path} does not exist`);
      return { ok, evidence: [{ check: 'source-entry-exists', subject: probe.path, ok }] };
    }
    case 'research': {
      if (env !== 'source-checkout') errors.push(`${where}: research check outside a checkout`);
      if (!RESEARCH_ROOT.test(probe.path)) {
        errors.push(`${where}: ${probe.path} is not under a research package`);
      }
      const ok = exists.has(probe.path);
      if (!ok) errors.push(`${where}: ${probe.path} does not exist`);
      const evidence: EvidenceItem[] = [
        { check: 'research-module-exists', subject: probe.path, ok },
      ];
      let scriptOk = true;
      if (probe.npmScript) {
        const script = facts.packageJson.scripts[probe.npmScript] ?? '';
        scriptOk = script.includes(probe.path);
        evidence.push({
          check: 'npm-script-runs-module',
          subject: `npm run ${probe.npmScript}`,
          ok: scriptOk,
        });
      }
      return { ok: ok && scriptOk, evidence };
    }
  }
}

function statusFor(
  cap: CapabilityDefinition,
  env: EnvironmentEntry,
  facts: CapabilityFacts,
  cliCommands: ReadonlySet<string>,
  errors: string[],
): EnvironmentStatus {
  if (!env.present) {
    return {
      status: 'unsupported',
      reason: env.evidence,
      evidence: [{ check: 'environment-present', subject: env.id, ok: false }],
    };
  }
  if (!cap.surfaces.includes(env.surface)) {
    return {
      status: 'unsupported',
      reason: 'Not offered on this surface.',
      evidence: [{ check: 'surface-declared', subject: env.surface, ok: false }],
    };
  }
  const probes = cap.checks[env.id] ?? [];
  if (probes.length === 0) {
    return {
      status: 'unsupported',
      reason: 'Not built for this surface yet.',
      evidence: [{ check: 'check-declared', subject: env.id, ok: false }],
    };
  }

  const outcomes = probes.map((p) => ({
    probe: p,
    ...evaluate(p, env.id, facts, cliCommands, errors, cap.id),
  }));
  const evidence = outcomes.flatMap((o) => o.evidence);
  const product = outcomes.filter((o) => PRODUCT_KINDS.has(o.probe.kind));
  if (product.length > 0 && product.every((o) => o.ok)) {
    const tagged = product.find((o) => o.experimentalTag);
    if (tagged) {
      return {
        status: 'experimental',
        reason: `Marked experimental in ${tagged.experimentalTag}.`,
        evidence,
      };
    }
    const gated = product.find((o) => o.gateOff);
    if (gated) {
      return { status: 'opt-in', reason: `Off until you turn on ${gated.gateOff}.`, evidence };
    }
    return { status: 'available', evidence };
  }
  const entry = outcomes.find((o) => o.probe.kind === 'source-entry' && o.ok);
  if (entry && entry.probe.kind === 'source-entry') {
    return {
      status: 'experimental',
      reason: `Runs only from a source checkout (${entry.probe.path}), not through a product command yet.`,
      evidence,
    };
  }
  const research = outcomes.find((o) => o.probe.kind === 'research' && o.ok);
  if (research && research.probe.kind === 'research') {
    return {
      status: 'research-only',
      reason: `Lives in the research lab (${research.probe.path}); no shipped artifact contains it.`,
      evidence,
    };
  }
  const missing = evidence.find((e) => !e.ok);
  return {
    status: 'unsupported',
    reason: missing ? `Missing: ${missing.check} ${missing.subject}.` : 'Not present.',
    evidence,
  };
}

/** Derive the manifest from collected facts. Pure: the same facts give the same manifest. */
export function deriveCapabilityManifest(
  facts: CapabilityFacts,
  catalog: readonly CapabilityDefinition[] = CAPABILITY_CATALOG,
  generator = 'scripts/capabilities.ts',
): DeriveResult {
  const errors: string[] = [];
  const cliCommands = new Set(facts.cliHelp === null ? [] : listedCliCommands(facts.cliHelp));
  const npmCommands = new Set(
    facts.npmPackage?.help ? listedCliCommands(facts.npmPackage.help) : [],
  );

  const ids = new Set<string>();
  for (const cap of catalog) {
    if (ids.has(cap.id)) errors.push(`duplicate capability id ${cap.id}`);
    ids.add(cap.id);
  }

  const registered = new Set(facts.extensionBundle?.registeredCommands ?? []);
  for (const id of facts.packageJson.commands) {
    if (facts.extensionBundle && !registered.has(id)) {
      errors.push(
        `command ${id} is contributed in package.json but the bundled extension never registers it`,
      );
    }
  }
  for (const bundle of [facts.extensionBundle, facts.cliBundle, facts.npmPackage?.bundle]) {
    for (const input of bundle?.inputs ?? []) {
      if (RESEARCH_ROOT.test(input))
        errors.push(`${bundle!.outfile} bundles research code ${input}`);
    }
  }

  const environments = environmentEntries(facts, errors);
  const capabilities: CapabilityEntry[] = catalog.map((cap) => {
    const byEnv = {} as Record<EnvironmentId, EnvironmentStatus>;
    for (const env of environments) {
      const commands = env.id === 'npm-cli' ? npmCommands : cliCommands;
      byEnv[env.id] = statusFor(cap, env, facts, commands, errors);
    }
    return {
      id: cap.id,
      name: cap.name,
      description: cap.description,
      surfaces: [...cap.surfaces],
      environments: byEnv,
    };
  });

  for (const env of environments) {
    if (env.present && capabilities.every((c) => c.environments[env.id].status === 'unsupported')) {
      errors.push(`${env.id} is present but no capability check covers it`);
    }
  }

  const probes = catalog.flatMap((c) => Object.values(c.checks).flatMap((p) => p ?? []));
  const usedCommands = new Set(probes.flatMap((p) => (p.kind === 'vscode-command' ? [p.id] : [])));
  const usedSettings = new Set(probes.flatMap((p) => (p.kind === 'vscode-setting' ? [p.key] : [])));
  const usedCli = new Set(probes.flatMap((p) => (p.kind === 'cli-command' ? [p.name] : [])));

  const manifest: CapabilityManifest = {
    schema: CAPABILITY_SCHEMA_ID,
    generator,
    statuses: [...CAPABILITY_STATUSES],
    environments,
    capabilities,
    unmapped: {
      vscodeCommands: facts.packageJson.commands.filter((c) => !usedCommands.has(c)).sort(),
      vscodeSettings: Object.keys(facts.packageJson.settings)
        .filter((k) => !usedSettings.has(k))
        .sort(),
      cliCommands: [...new Set([...cliCommands, ...npmCommands])]
        .filter((c) => !usedCli.has(c))
        .sort(),
    },
  };
  return { manifest, errors };
}

/** Byte-stable serialization used for the committed file and for `--check`. */
export function serializeCapabilityManifest(manifest: CapabilityManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}
