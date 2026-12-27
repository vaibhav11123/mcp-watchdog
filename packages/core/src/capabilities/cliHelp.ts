const BARE = /^[a-z][a-z0-9-]*$/;
const INVOCATION = /mcp-watchdog(?:\.mjs)?\b/;

/**
 * The subcommands a `mcp-watchdog --help` text lists. A usage line names its command as the
 * first bare word after the program name (`mcp-watchdog guard [--off] …`); a usage line with
 * no such word, or that line's continuation, lists them as a bracketed alternation
 * (`[doctor|status|fix]`). A `Commands` section lists one indented command per line
 * (`  doctor  Check each …`) until the next blank line. Everything from a `Notes:` line onward
 * is prose and is ignored.
 */
export function listedCliCommands(help: string): string[] {
  const found = new Set<string>();
  let commandless = false;
  let inCommands = false;
  for (const raw of help.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^notes:?$/i.test(line)) break;
    if (/^commands:?$/i.test(line)) {
      inCommands = true;
      continue;
    }
    if (inCommands) {
      const first = line.split(/\s+/)[0] ?? '';
      if (line === '' || !/^\s/.test(raw)) inCommands = false;
      else if (BARE.test(first)) {
        found.add(first);
        continue;
      }
    }
    const at = line.search(INVOCATION);
    if (at >= 0) {
      const rest = line.slice(at).replace(INVOCATION, '').trim();
      const first = rest.split(/\s+/)[0] ?? '';
      commandless = !BARE.test(first);
      if (commandless) addAlternations(rest, found);
      else found.add(first);
    } else if (commandless && line.startsWith('[')) {
      addAlternations(line, found);
    } else if (!line.startsWith('[')) {
      commandless = false;
    }
  }
  return [...found].sort();
}

function addAlternations(text: string, into: Set<string>): void {
  for (const m of text.matchAll(/\[([^\]]+)\]/g)) {
    const words = m[1]!.split('|').map((w) => w.trim());
    if (words.length > 1 && words.every((w) => BARE.test(w))) words.forEach((w) => into.add(w));
  }
}
