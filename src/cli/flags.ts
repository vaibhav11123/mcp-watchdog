/**
 * A usage mistake. The message says what is wrong; `helpFor` names the command
 * whose --help to point at, or `next` gives the exact command that fixes it.
 */
export class UsageError extends Error {
  constructor(
    message: string,
    readonly fix: { readonly helpFor?: string; readonly next?: readonly string[] } = {},
  ) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface FlagSpec {
  /** Flag (and aliases) → canonical name, for flags without a value. */
  readonly booleans?: Readonly<Record<string, string>>;
  /** Flag → canonical name, for flags that take one value. Repeats are collected. */
  readonly values?: Readonly<Record<string, string>>;
  readonly maxPositionals?: number;
}

export interface ParsedFlags {
  readonly booleans: ReadonlySet<string>;
  readonly values: ReadonlyMap<string, readonly string[]>;
  readonly positionals: readonly string[];
}

/** Strict command-local parser: an unknown flag or a missing value is a UsageError. */
export function parseFlags(argv: readonly string[], spec: FlagSpec, command: string): ParsedFlags {
  const booleans = new Set<string>();
  const values = new Map<string, string[]>();
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (spec.booleans?.[flag] && eq < 0) {
      booleans.add(spec.booleans[flag]);
    } else if (spec.values?.[flag]) {
      const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined || v === '' || (eq < 0 && v.startsWith('-'))) {
        throw new UsageError(`${flag} needs a value`, { helpFor: command });
      }
      const name = spec.values[flag];
      values.set(name, [...(values.get(name) ?? []), v]);
    } else if (a.startsWith('-') && a !== '-') {
      throw new UsageError(`unknown option ${flag} for ${command}`, { helpFor: command });
    } else {
      positionals.push(a);
    }
  }
  if (positionals.length > (spec.maxPositionals ?? 0)) {
    const extra = positionals[spec.maxPositionals ?? 0]!;
    throw new UsageError(`unexpected argument ${extra} for ${command}`, { helpFor: command });
  }
  return { booleans, values, positionals };
}

export function lastValue(flags: ParsedFlags, name: string): string | undefined {
  const all = flags.values.get(name);
  return all ? all[all.length - 1] : undefined;
}
