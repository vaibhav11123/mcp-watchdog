const BARE = /^[a-z][a-z0-9-]*$/;
const INVOCATION = /mcp-watchdog(?:\.mjs)?\b/;

/**
 * The subcommands a `mcp-watchdog --help` text lists. A usage line names its command as the
 * first bare word after the program name (`mcp-watchdog guard [--off] …`); a usage line with
 * no such word, or its continuation line, lists them as a bracketed alternation
 * (`[doctor|status|fix]`). Everything from a `Notes:` line onward is prose and is ignored.
 */
export function listedCliCommands(help: string): string[] {
  const found = new Set<string>();
  let inUsage = false;
  for (const raw of help.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^notes:?$/i.test(line)) break;
    const at = line.search(INVOCATION);
    if (at >= 0) {
      inUsage = true;
      const rest = line.slice(at).replace(INVOCATION, '').trim();
      const first = rest.split(/\s+/)[0] ?? '';
      if (BARE.test(first)) {
        found.add(first);
        continue;
      }
      addAlternations(rest, found);
    } else if (inUsage && line.startsWith('[')) {
      addAlternations(line, found);
    } else {
      inUsage = false;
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
