import * as fs from 'fs';
import * as path from 'path';

/**
 * `lab reproduce <id>` resolves a published demonstration to the commands that
 * rerun it. It never runs them: the lab needs a repository checkout and, for
 * some packs, pinned host CLIs.
 */

export interface LabEntry {
  readonly id: string;
  readonly title: string;
  readonly needs: string;
  /** Run from the root of a checkout. */
  readonly commands: readonly string[];
  readonly note?: string;
}

const CLONE = 'git clone https://github.com/vaibhav11123/mcp-watchdog.git && cd mcp-watchdog';

export const LAB_ENTRIES: readonly LabEntry[] = [
  {
    id: 'harness',
    title: 'Detection harness: 31 labelled MCP servers (12 healthy, 19 faulty)',
    needs: 'Node 22 and npm; no credentials, no network after npm ci',
    commands: ['npm ci', 'npm run harness'],
  },
  {
    id: 'field-study',
    title: 'Registry field study: 150 credential-free stdio servers',
    needs: 'Node 22, npm and network (each server installs from its registry package)',
    commands: [
      'npm ci',
      'npx tsx scripts/registry-field-study.ts --manifest packages/detection-harness/corpus/registry-2026-12-18.json --out /tmp/registry-raw.jsonl --concurrency 4',
    ],
  },
  {
    id: 'effective-access',
    title: 'Effective-access investigation (reports/effective-access/console)',
    needs: 'Linux x64, Node 22, npm and git; no API keys and no spend',
    commands: [
      'mkdir -p /tmp/ea-reproduce && cp reports/effective-access/console/downloads/reproduce.sh /tmp/ea-reproduce/',
      'cd /tmp/ea-reproduce && bash reproduce.sh',
    ],
    note: 'reproduce.sh clones a fresh checkout into the directory it runs from, so it runs outside this one.',
  },
  ...['001', '002', '003', '004'].map(
    (n): LabEntry => ({
      id: `mcp-${n}`,
      title: `Reliability reproduction MCP-${n} (reproductions/MCP-${n})`,
      needs: `See reproductions/MCP-${n}/README.md for pinned versions`,
      commands: ['npm ci', `bash reproductions/MCP-${n}/reproduce.sh`],
    }),
  ),
];

/** The checkout root above `from`, or null outside a checkout. */
export function findCheckout(from: string): string | null {
  let dir = path.resolve(from);
  for (;;) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        name?: string;
      };
      if (
        pkg.name === 'mcp-watchdog' &&
        fs.existsSync(path.join(dir, 'packages', 'reliability-bench'))
      ) {
        return dir;
      }
    } catch {
      /* not this level */
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export interface LabResolution {
  readonly ok: boolean;
  readonly command: 'lab reproduce';
  readonly executes: false;
  readonly id?: string;
  readonly title?: string;
  readonly needs?: string;
  readonly checkout?: string | null;
  readonly commands?: readonly string[];
  readonly note?: string;
  readonly available: ReadonlyArray<{ id: string; title: string }>;
  readonly message?: string;
}

export function resolveLab(id: string | undefined, cwd: string): LabResolution {
  const available = LAB_ENTRIES.map((e) => ({ id: e.id, title: e.title }));
  if (!id) {
    return {
      ok: false,
      command: 'lab reproduce',
      executes: false,
      available,
      message: 'name a demonstration: mcp-watchdog lab reproduce <id>',
    };
  }
  const entry = LAB_ENTRIES.find((e) => e.id === id.toLowerCase());
  if (!entry) {
    return {
      ok: false,
      command: 'lab reproduce',
      executes: false,
      available,
      message: `unknown demonstration: ${id}`,
    };
  }
  const checkout = findCheckout(cwd);
  return {
    ok: true,
    command: 'lab reproduce',
    executes: false,
    id: entry.id,
    title: entry.title,
    needs: entry.needs,
    checkout,
    commands: checkout ? [`cd ${checkout}`, ...entry.commands] : [CLONE, ...entry.commands],
    ...(entry.note ? { note: entry.note } : {}),
    available,
  };
}
