/**
 * `mcp-watchdog/capabilities/v1`: what each install of MCP Watchdog can do.
 *
 * Statuses are never written by hand. `scripts/capabilities.ts` derives them
 * from the package manifest, the bundles the build produces, the built CLI's
 * help and the file lists of the real artifacts, then commits the result as
 * `capabilities.json` next to this file.
 */

export const CAPABILITY_SCHEMA_ID = 'mcp-watchdog/capabilities/v1';

export const CAPABILITY_STATUSES = [
  'available',
  'opt-in',
  'experimental',
  'research-only',
  'unsupported',
] as const;
export type CapabilityStatus = (typeof CAPABILITY_STATUSES)[number];

export const SURFACES = ['extension', 'cli', 'agent-skill', 'mcp-adapter'] as const;
export type Surface = (typeof SURFACES)[number];

/** Each environment is one way a customer gets Watchdog, and belongs to one surface. */
export const ENVIRONMENTS = [
  'vscode-extension',
  'source-checkout',
  'npm-cli',
  'agent-skill',
  'mcp-adapter',
] as const;
export type EnvironmentId = (typeof ENVIRONMENTS)[number];

export const ENVIRONMENT_SURFACE: Readonly<Record<EnvironmentId, Surface>> = {
  'vscode-extension': 'extension',
  'source-checkout': 'cli',
  'npm-cli': 'cli',
  'agent-skill': 'agent-skill',
  'mcp-adapter': 'mcp-adapter',
};

/** One executable check and its outcome. `subject` names what was checked, never a value. */
export interface EvidenceItem {
  check: string;
  subject: string;
  ok: boolean;
  detail?: string;
}

export interface EnvironmentStatus {
  status: CapabilityStatus;
  /** Plain-language reason, for every status other than `available`. */
  reason?: string;
  evidence: EvidenceItem[];
}

export interface CapabilityEntry {
  id: string;
  name: string;
  description: string;
  surfaces: Surface[];
  environments: Record<EnvironmentId, EnvironmentStatus>;
}

export interface EnvironmentEntry {
  id: EnvironmentId;
  surface: Surface;
  name: string;
  present: boolean;
  /** How presence was decided, or why the environment is absent. */
  evidence: string;
  /** The artifact's file list as its own packaging tool reports it, when there is one. */
  artifact?: { lister: string; files: string[] };
}

export interface CapabilityManifest {
  schema: typeof CAPABILITY_SCHEMA_ID;
  generator: string;
  statuses: CapabilityStatus[];
  environments: EnvironmentEntry[];
  capabilities: CapabilityEntry[];
  /** Contributed commands, settings and CLI commands no capability checks. Informational. */
  unmapped: { vscodeCommands: string[]; vscodeSettings: string[]; cliCommands: string[] };
}

const ID = /^[a-z][a-z0-9-]*$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((s) => typeof s === 'string');
}

/** Structural validation of a manifest. Returns every problem found; empty means valid. */
export function validateCapabilityManifest(value: unknown): string[] {
  const errors: string[] = [];
  if (!isObject(value)) return ['manifest is not an object'];
  if (value.schema !== CAPABILITY_SCHEMA_ID) errors.push(`schema must be ${CAPABILITY_SCHEMA_ID}`);
  if (typeof value.generator !== 'string') errors.push('generator must be a string');
  if (
    !isStringArray(value.statuses) ||
    value.statuses.join() !== (CAPABILITY_STATUSES as readonly string[]).join()
  ) {
    errors.push(`statuses must be exactly ${CAPABILITY_STATUSES.join(', ')}`);
  }

  const envs = value.environments;
  if (!Array.isArray(envs)) errors.push('environments must be an array');
  else {
    const ids = envs.map((e) => (isObject(e) ? e.id : undefined));
    if (ids.join() !== (ENVIRONMENTS as readonly string[]).join()) {
      errors.push(`environments must list ${ENVIRONMENTS.join(', ')} in order`);
    }
    for (const e of envs) {
      if (!isObject(e)) continue;
      const id = String(e.id);
      if (e.surface !== ENVIRONMENT_SURFACE[id as EnvironmentId]) {
        errors.push(`environment ${id}: wrong surface`);
      }
      if (typeof e.present !== 'boolean') errors.push(`environment ${id}: present must be boolean`);
      if (typeof e.name !== 'string' || !e.name) errors.push(`environment ${id}: name missing`);
      if (typeof e.evidence !== 'string' || !e.evidence) {
        errors.push(`environment ${id}: evidence missing`);
      }
      if (e.artifact !== undefined) {
        if (
          !isObject(e.artifact) ||
          typeof e.artifact.lister !== 'string' ||
          !isStringArray(e.artifact.files)
        ) {
          errors.push(`environment ${id}: artifact must have lister and files`);
        }
      }
    }
  }

  const caps = value.capabilities;
  if (!Array.isArray(caps)) errors.push('capabilities must be an array');
  else {
    const seen = new Set<string>();
    for (const c of caps) {
      if (!isObject(c) || typeof c.id !== 'string' || !ID.test(c.id)) {
        errors.push('capability id must be kebab-case');
        continue;
      }
      if (seen.has(c.id)) errors.push(`capability ${c.id}: duplicate id`);
      seen.add(c.id);
      if (typeof c.name !== 'string' || !c.name) errors.push(`capability ${c.id}: name missing`);
      if (typeof c.description !== 'string' || !c.description) {
        errors.push(`capability ${c.id}: description missing`);
      }
      if (
        !isStringArray(c.surfaces) ||
        c.surfaces.length === 0 ||
        !c.surfaces.every((s) => (SURFACES as readonly string[]).includes(s))
      ) {
        errors.push(
          `capability ${c.id}: surfaces must be non-empty and from ${SURFACES.join(', ')}`,
        );
      }
      if (!isObject(c.environments)) {
        errors.push(`capability ${c.id}: environments missing`);
        continue;
      }
      for (const env of ENVIRONMENTS) {
        const s = c.environments[env];
        if (!isObject(s)) {
          errors.push(`capability ${c.id}: no status for ${env}`);
          continue;
        }
        if (!(CAPABILITY_STATUSES as readonly string[]).includes(String(s.status))) {
          errors.push(`capability ${c.id} in ${env}: unknown status ${String(s.status)}`);
        }
        if (s.status !== 'available' && (typeof s.reason !== 'string' || !s.reason)) {
          errors.push(`capability ${c.id} in ${env}: ${String(s.status)} needs a reason`);
        }
        if (!Array.isArray(s.evidence) || s.evidence.length === 0) {
          errors.push(`capability ${c.id} in ${env}: no evidence`);
        } else if (
          !s.evidence.every(
            (ev) =>
              isObject(ev) &&
              typeof ev.check === 'string' &&
              typeof ev.subject === 'string' &&
              typeof ev.ok === 'boolean',
          )
        ) {
          errors.push(`capability ${c.id} in ${env}: malformed evidence`);
        }
      }
    }
  }

  const unmapped = value.unmapped;
  if (
    !isObject(unmapped) ||
    !isStringArray(unmapped.vscodeCommands) ||
    !isStringArray(unmapped.vscodeSettings) ||
    !isStringArray(unmapped.cliCommands)
  ) {
    errors.push('unmapped must list vscodeCommands, vscodeSettings and cliCommands');
  }
  return errors;
}
