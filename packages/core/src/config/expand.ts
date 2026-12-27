/**
 * Shell-style `${VAR}` expansion as Claude Code, Copilot CLI and Gemini CLI document it. Each
 * host differs in what it accepts and what an unset variable becomes, so the dialect is a
 * parameter. Missing variables are reported by name only.
 */

export interface PosixExpandOptions {
  /** Accept bare `$VAR` as well as `${VAR}` (Copilot CLI, Gemini CLI). */
  bare: boolean;
  /** Accept `${VAR:-default}` (Claude Code, Copilot CLI). */
  defaults: boolean;
  /** What an unset variable without a default becomes. */
  missing: 'keep' | 'empty';
  /** Accept `%VAR%` (Gemini CLI on Windows). */
  percent?: boolean;
}

const BRACED = /\$\{([A-Za-z_][A-Za-z0-9_]*)(:-([^}]*))?\}/g;
const BARE = /\$([A-Za-z_][A-Za-z0-9_]*)/g;
const PERCENT = /%([A-Za-z_][A-Za-z0-9_]*)%/g;

export function expandPosixVars<V>(
  value: V,
  env: Readonly<Record<string, string | undefined>>,
  opts: PosixExpandOptions,
  missing: Set<string>,
): V {
  const lookup = (match: string, name: string, fallback?: string): string => {
    const v = env[name];
    if (v !== undefined) return v;
    if (fallback !== undefined) return fallback;
    missing.add(name);
    return opts.missing === 'empty' ? '' : match;
  };
  const expandString = (s: string): string => {
    let out = s.replace(BRACED, (match, name: string, hasDefault?: string, fallback?: string) =>
      hasDefault !== undefined && !opts.defaults ? match : lookup(match, name, fallback),
    );
    if (opts.bare) out = out.replace(BARE, (match, name: string) => lookup(match, name));
    if (opts.percent) out = out.replace(PERCENT, (match, name: string) => lookup(match, name));
    return out;
  };
  if (typeof value === 'string') return expandString(value) as V;
  if (Array.isArray(value)) {
    return value.map((item) => expandPosixVars(item, env, opts, missing)) as V;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = expandPosixVars(item, env, opts, missing);
    }
    return out as V;
  }
  return value;
}

/** Placeholders a value still holds after expansion: `${env:NAME}` and `${input:id}` names. */
export function unresolvedPlaceholders(value: unknown): { env: string[]; inputs: string[] } {
  const env = new Set<string>();
  const inputs = new Set<string>();
  const visit = (v: unknown): void => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)) env.add(m[1]!);
      for (const m of v.matchAll(/\$\{input:([^}]+)\}/g)) inputs.add(m[1]!);
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (v !== null && typeof v === 'object') Object.values(v).forEach(visit);
  };
  visit(value);
  return { env: [...env], inputs: [...inputs] };
}
