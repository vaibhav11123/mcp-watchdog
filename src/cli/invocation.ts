import * as path from 'path';

/** Quotes one shell word only when it needs it (POSIX single quotes). `<placeholders>` stay as written. */
export function shellWord(word: string): string {
  if (word !== '' && /^[\w@%+=:,./-]+$/.test(word)) return word;
  if (/<[^>]+>/.test(word)) return word;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/**
 * How the user started Watchdog, so every `next` command in the output can be
 * pasted as is: `mcp-watchdog`, `npx mcp-watchdog`, or `node <path>` from a
 * checkout. `MCP_WATCHDOG_INVOCATION` overrides it for wrappers.
 */
export function invocationPrefix(
  entry: string | undefined = process.argv[1],
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.MCP_WATCHDOG_INVOCATION?.trim();
  if (override) return override;
  const file = (entry ?? '').replace(/\\/g, '/');
  if (/\/_npx\//.test(file)) return 'npx mcp-watchdog';
  if (/\/node_modules\//.test(file)) return 'mcp-watchdog';
  if (/(?:^|\/)bin\/mcp-watchdog\.mjs$|(?:^|\/)dist\/cli\.js$/.test(file)) {
    const rel = path.relative(cwd, file).replace(/\\/g, '/');
    const shown = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file;
    return `node ${shellWord(shown)}`;
  }
  return 'mcp-watchdog';
}

/** `<prefix> <command> [args] [--cwd <dir>]`, with --cwd only when it differs from where the user is. */
export function commandLine(
  prefix: string,
  words: readonly string[],
  cwd: string,
  processCwd = process.cwd(),
): string {
  const parts = [prefix, ...words.map(shellWord)];
  if (path.resolve(cwd) !== path.resolve(processCwd)) parts.push('--cwd', shellWord(cwd));
  return parts.join(' ');
}
