import manifestJson from './capabilities.json';
import {
  ENVIRONMENTS,
  validateCapabilityManifest,
  type CapabilityManifest,
  type EnvironmentId,
} from './schema';

/** The committed, generated manifest, validated before use. */
export function loadCapabilityManifest(raw: unknown = manifestJson): CapabilityManifest {
  const errors = validateCapabilityManifest(raw);
  if (errors.length > 0) throw new Error(`invalid capability manifest: ${errors.join('; ')}`);
  return raw as CapabilityManifest;
}

export const CAPABILITIES_USAGE = 'usage: mcp-watchdog capabilities [--json] [--environment <id>]';

/**
 * `mcp-watchdog capabilities`: what each Watchdog surface can do. `--json` prints the
 * manifest (or one environment's view with `--environment`); otherwise plain text.
 * Exit 0, or 2 on a usage error.
 */
export function runCapabilitiesCommand(
  argv: readonly string[],
  manifest: CapabilityManifest = loadCapabilityManifest(),
): { stdout: string; exitCode: number } {
  let json = false;
  let env: EnvironmentId | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === 'capabilities') continue;
    if (a === '--json') json = true;
    else if (a === '--environment') {
      const v = argv[++i];
      if (!v || !(ENVIRONMENTS as readonly string[]).includes(v)) {
        return {
          stdout: `${CAPABILITIES_USAGE}\nenvironments: ${ENVIRONMENTS.join(', ')}\n`,
          exitCode: 2,
        };
      }
      env = v as EnvironmentId;
    } else {
      return { stdout: `${CAPABILITIES_USAGE}\n`, exitCode: 2 };
    }
  }

  if (json) {
    const out = env ? environmentView(manifest, env) : manifest;
    return { stdout: `${JSON.stringify(out, null, 2)}\n`, exitCode: 0 };
  }
  return { stdout: renderText(manifest, env), exitCode: 0 };
}

function environmentView(manifest: CapabilityManifest, env: EnvironmentId): object {
  return {
    schema: manifest.schema,
    environment: manifest.environments.find((e) => e.id === env),
    capabilities: manifest.capabilities.map((c) => ({
      id: c.id,
      name: c.name,
      description: c.description,
      status: c.environments[env].status,
      reason: c.environments[env].reason,
    })),
  };
}

function renderText(manifest: CapabilityManifest, only?: EnvironmentId): string {
  const lines: string[] = [];
  for (const env of manifest.environments) {
    if (only ? env.id !== only : !env.present) continue;
    lines.push(env.name);
    if (!env.present) lines.push(`  ${env.evidence}`);
    for (const c of manifest.capabilities) {
      const s = c.environments[env.id];
      if (!only && s.status === 'unsupported') continue;
      const reason = s.status === 'available' ? '' : ` (${s.reason})`;
      lines.push(`  ${s.status.padEnd(14)} ${c.name}${reason}`);
    }
    lines.push('');
  }
  const absent = manifest.environments.filter((e) => !e.present).map((e) => e.name);
  if (!only && absent.length > 0) lines.push(`Not in this repository yet: ${absent.join(', ')}.`);
  return `${lines.join('\n').trimEnd()}\n`;
}
