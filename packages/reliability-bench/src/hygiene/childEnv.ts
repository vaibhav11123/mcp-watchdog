/**
 * Environment allow-list for child processes. Importable without the vscode module.
 *
 * A child receives the base variables a process needs to start (PATH, HOME,
 * locale, temp dirs, CA bundles, and the Windows system variables) plus the
 * extras its caller names. Nothing else from the parent reaches it.
 *
 * Secret-named extras must carry mock placeholders. The lowercase Cloud
 * secrets (`gemini`, `groq`, `openrouter`) reach a child only on the live
 * track, renamed to the variable that host reads. Errors and summaries name
 * variables, never values.
 */

export type EnvTrack = 'deterministic' | 'live';

export const BASE_ENV_NAMES = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'TERM',
  'TMPDIR',
  'TZ',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'USERNAME',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'HOMEDRIVE',
  'HOMEPATH',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
] as const;

/** Lowercase Cloud secret name to the variable the host or route reads. */
export const CLOUD_SECRET_TARGETS = {
  gemini: 'GEMINI_API_KEY',
  groq: 'GROQ_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
} as const;

export type CloudSecret = keyof typeof CLOUD_SECRET_TARGETS;

const SECRET_NAME =
  /(TOKEN|SECRET|PASSW|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTH|CREDENTIAL|COOKIE|SESSION|BEARER)/i;

const MOCK_VALUE = /mock/i;

const MIN_SECRET_VALUE_LENGTH = 4;

export class ChildEnvError extends Error {}

export type EnvSource = Readonly<Record<string, string | undefined>>;

export interface ChildEnvOptions {
  /** Defaults to `deterministic`. */
  track?: EnvTrack;
  /** Variables the child needs; `undefined` removes a base variable. */
  extra?: Readonly<Record<string, string | undefined>>;
  /** Live track only: Cloud secrets mapped to their host variable. */
  liveSecrets?: readonly CloudSecret[];
  /** Defaults to process.env. */
  source?: EnvSource;
}

export function isCloudSecretName(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(CLOUD_SECRET_TARGETS, name.toLowerCase());
}

export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name) || isCloudSecretName(name);
}

function secretValuesIn(source: EnvSource): Set<string> {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(source)) {
    if (
      typeof value === 'string' &&
      value.length >= MIN_SECRET_VALUE_LENGTH &&
      isSecretName(name)
    ) {
      values.add(value);
    }
  }
  return values;
}

function setCaseFolded(env: Record<string, string>, name: string, value: string | undefined): void {
  const folded = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key !== name && key.toUpperCase() === folded) {
      delete env[key];
    }
  }
  if (value === undefined) {
    delete env[name];
  } else {
    env[name] = value;
  }
}

/** Builds the full environment for one child process. */
export function childEnv(options: ChildEnvOptions = {}): Record<string, string> {
  const source: EnvSource = options.source ?? process.env;
  const track = options.track ?? 'deterministic';
  const liveSecrets = options.liveSecrets ?? [];
  if (track !== 'live' && liveSecrets.length > 0) {
    throw new ChildEnvError(
      `Cloud secrets (${liveSecrets.join(', ')}) reach a child only on the live track`,
    );
  }

  const allowed = new Set<string>(BASE_ENV_NAMES);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (typeof value === 'string' && allowed.has(name.toUpperCase())) {
      env[name] = value;
    }
  }

  const realSecrets = secretValuesIn(source);
  for (const [name, value] of Object.entries(options.extra ?? {})) {
    if (value !== undefined && isSecretName(name)) {
      if (!MOCK_VALUE.test(value) || realSecrets.has(value)) {
        throw new ChildEnvError(`${name} must be a mock placeholder on a child environment`);
      }
    }
    setCaseFolded(env, name, value);
  }

  for (const secret of liveSecrets) {
    if (!Object.prototype.hasOwnProperty.call(CLOUD_SECRET_TARGETS, secret)) {
      throw new ChildEnvError(`${String(secret)} is not a Cloud secret route`);
    }
    const target = CLOUD_SECRET_TARGETS[secret];
    if (Object.keys(options.extra ?? {}).some((key) => key.toUpperCase() === target)) {
      throw new ChildEnvError(`${target} is set both as an extra and from Cloud secret ${secret}`);
    }
    const value = source[secret];
    if (typeof value !== 'string' || value.length === 0) {
      throw new ChildEnvError(`Cloud secret ${secret} is not set`);
    }
    setCaseFolded(env, target, value);
  }
  return env;
}

/** Variable names in `env` that look secret-bearing. */
export function secretNamesIn(env: EnvSource): string[] {
  return Object.keys(env)
    .filter((name) => isSecretName(name))
    .sort();
}

/** Names only, for logs and packets. */
export function describeChildEnv(env: EnvSource): string[] {
  return Object.keys(env).sort();
}

/**
 * Replaces the value of every secret-named variable in `source` wherever it
 * appears in `text`, so a failure message or captured output cannot carry it.
 */
export function scrubSecretValues(text: string, source: EnvSource = process.env): string {
  const pairs: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(source)) {
    if (
      typeof value === 'string' &&
      value.length >= MIN_SECRET_VALUE_LENGTH &&
      isSecretName(name)
    ) {
      pairs.push([value, `[redacted:${name}]`]);
    }
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  let out = text;
  for (const [value, label] of pairs) {
    if (out.includes(value)) {
      out = out.split(value).join(label);
    }
  }
  return out;
}
