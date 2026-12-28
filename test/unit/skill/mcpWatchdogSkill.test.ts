import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { COMMANDS, findCommand } from '../../../src/cli/commands';
import type { CliIo } from '../../../src/cli/commands/types';
import { EXIT, OUTCOME_EXIT, document, finding, type CliDocument } from '../../../src/cli/contract';
import { runCli } from '../../../src/cli/main';
import { PACK_ALLOWLIST, SKILL_FILES } from '../../../scripts/pack-cli.mjs';

/**
 * The portable Agent Skill in skills/mcp-watchdog must stay loadable by every client
 * (Agent Skills spec frontmatter only) and must never drift from the CLI it teaches:
 * every command, option, env var, exit code and document key it names has to exist.
 */

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SKILL_DIR = path.join(ROOT, 'skills', 'mcp-watchdog');
const SPEC_FIELDS = [
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
];

function skillFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else out.push(path.relative(SKILL_DIR, abs).replace(/\\/g, '/'));
    }
  };
  walk(SKILL_DIR);
  return out.sort();
}

const read = (rel: string) => fs.readFileSync(path.join(SKILL_DIR, rel), 'utf8');
const markdownFiles = () => skillFiles().filter((f) => f.endsWith('.md'));

interface Frontmatter {
  fields: Record<string, string>;
  metadata: Record<string, string>;
  order: string[];
  body: string;
}

/**
 * A deliberately strict reader for the frontmatter subset portable skills use: one
 * `key: value` per line, plus a `metadata:` map of indented `key: value` string pairs.
 * Anything else (lists, block scalars, anchors, nesting) fails, so the file stays simple
 * enough for every client's YAML reader.
 */
function parseFrontmatter(text: string): Frontmatter {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!m) throw new Error('SKILL.md must start with --- frontmatter ---');
  const fields: Record<string, string> = {};
  const metadata: Record<string, string> = {};
  const order: string[] = [];
  let inMetadata = false;
  for (const line of m[1]!.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const nested = /^ {2}([a-z0-9][a-z0-9-]*): (.+)$/.exec(line);
    if (inMetadata && nested) {
      metadata[nested[1]!] = nested[2]!;
      continue;
    }
    const top = /^([a-z][\w-]*):(?: (.+))?$/.exec(line);
    if (!top) throw new Error(`unsupported frontmatter line: ${line}`);
    const [, key, value] = top;
    if (order.includes(key!)) throw new Error(`duplicate frontmatter key ${key}`);
    order.push(key!);
    inMetadata = key === 'metadata' && value === undefined;
    if (!inMetadata) {
      if (value === undefined) throw new Error(`frontmatter key ${key} has no value`);
      if (/^[[{|>&*!'"]/.test(value)) throw new Error(`keep ${key} a plain scalar: ${value}`);
      if (/: |\s#/.test(value)) throw new Error(`${key} has ": " or " #", which YAML misreads`);
      fields[key!] = value;
    }
  }
  return { fields, metadata, order, body: m[2]! };
}

/** Inline code spans and fenced code lines: everything the skill tells an agent to type. */
function snippets(markdown: string): string[] {
  const out: string[] = [];
  const withoutFences = markdown.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code: string) => {
    out.push(...code.split('\n').filter((l) => l.trim()));
    return '';
  });
  for (const m of withoutFences.matchAll(/`([^`\n]+)`/g)) out.push(m[1]!);
  return out;
}

const PREFIX = /(?:^|\s)(?:node bin\/mcp-watchdog\.mjs|(?:npx )?mcp-watchdog)(?=\s|$)(.*)$/;

interface Invocation {
  snippet: string;
  command: string;
  tokens: string[];
}

/** `mcp-watchdog <command> ...` lines, plus snippets that start with a bare command word and an option. */
function invocations(all: readonly string[]): Invocation[] {
  const out: Invocation[] = [];
  for (const snippet of all) {
    const prefixed = PREFIX.exec(snippet);
    let rest: string[];
    if (prefixed) rest = prefixed[1]!.trim().split(/\s+/).filter(Boolean);
    else if (/^[a-z]+ -/.test(snippet) && findCommand(snippet.split(' ')[0]!)) {
      rest = snippet.split(/\s+/);
    } else continue;
    const first = rest[0];
    if (first === undefined || first.startsWith('-')) {
      out.push({ snippet, command: 'doctor', tokens: rest });
    } else if (first.startsWith('<')) {
      out.push({ snippet, command: '<any>', tokens: rest.slice(1) });
    } else {
      out.push({ snippet, command: first, tokens: rest.slice(1) });
    }
  }
  return out;
}

const FLAG = /(?<![\w-])--?[a-zA-Z][\w-]*/g;
const flagsIn = (text: string) => new Set(text.match(FLAG) ?? []);

let tmp: string;
const help = new Map<string, string>();
let globalHelp = '';
/** Only the Options section of top-level --help: its prose also mentions command options. */
let globalOptions = '';

async function capture(argv: string[]): Promise<{ code: number; out: string }> {
  let out = '';
  const io: Partial<CliIo> = {
    stdout: (t) => {
      out += t;
    },
    stderr: () => {},
    stdoutIsTTY: false,
    stdinIsTTY: false,
    ask: async () => {
      throw new Error('no terminal in this test');
    },
    env: { PATH: process.env.PATH, MCP_WATCHDOG_INVOCATION: 'mcp-watchdog' },
    home: tmp,
    processCwd: tmp,
  };
  const code = await runCli(argv, io);
  return { code, out };
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-skill-'));
  globalHelp = (await capture(['--help'])).out;
  globalOptions = /\nOptions\n([\s\S]*?)\n\n/.exec(globalHelp)?.[1] ?? '';
  for (const c of COMMANDS) help.set(c.name, (await capture([c.name, '--help'])).out);
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('skills/mcp-watchdog: Agent Skills spec', () => {
  let fm: Frontmatter;
  beforeAll(() => {
    fm = parseFrontmatter(read('SKILL.md'));
  });

  it('parses as portable YAML frontmatter', () => {
    expect(() => parseFrontmatter(read('SKILL.md'))).not.toThrow();
  });

  it('uses only the six portable frontmatter fields', () => {
    for (const key of fm.order) expect(SPEC_FIELDS, key).toContain(key);
  });

  it('has a valid name equal to its folder', () => {
    const name = fm.fields.name!;
    expect(name.length).toBeGreaterThanOrEqual(1);
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(name).toBe(path.basename(SKILL_DIR));
  });

  it('has a description within 1024 characters that says when to use it and when not', () => {
    const d = fm.fields.description!;
    expect(d.length).toBeGreaterThan(0);
    expect(d.length).toBeLessThanOrEqual(1024);
    expect(d).toContain('USE FOR');
    expect(d).toContain('NOT FOR');
  });

  it('keeps compatibility within 500 characters and metadata as a string map', () => {
    if (fm.fields.compatibility !== undefined) {
      expect(fm.fields.compatibility.length).toBeLessThanOrEqual(500);
    }
    if (fm.order.includes('metadata')) expect(Object.keys(fm.metadata).length).toBeGreaterThan(0);
    for (const v of Object.values(fm.metadata)) expect(typeof v).toBe('string');
  });

  it('does not pre-approve shell commands (the client keeps asking the user)', () => {
    expect(fm.order).not.toContain('allowed-tools');
  });

  it('keeps the body short and its references one level deep', () => {
    expect(fm.body.split('\n').length).toBeLessThan(500);
    // About 4 characters per token: the spec recommends under 5000 tokens.
    expect(fm.body.length).toBeLessThan(20_000);
    for (const f of skillFiles()) {
      expect(f === 'SKILL.md' || /^references\/[a-z0-9-]+\.md$/.test(f), f).toBe(true);
    }
  });

  it('links every reference file, and every relative link resolves', () => {
    const linked = new Set<string>();
    for (const file of markdownFiles()) {
      for (const m of read(file).matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
        const target = m[1]!;
        if (/^[a-z]+:/.test(target)) continue;
        const rel = path.posix.normalize(path.posix.join(path.posix.dirname(file), target));
        expect(fs.existsSync(path.join(SKILL_DIR, rel)), `${file} -> ${target}`).toBe(true);
        if (file === 'SKILL.md') linked.add(rel);
      }
    }
    for (const f of skillFiles().filter((x) => x.startsWith('references/'))) {
      expect(linked, `SKILL.md should link ${f}`).toContain(f);
    }
  });
});

describe('skills/mcp-watchdog: no drift from the CLI', () => {
  const all = markdownFiles().flatMap((f) => snippets(read(f)));
  const calls = invocations(all);
  const knownFlags = () => {
    const s = flagsIn(globalHelp);
    for (const h of help.values()) for (const f of flagsIn(h)) s.add(f);
    return s;
  };

  it('finds the commands it teaches', () => {
    const used = new Set(calls.map((c) => c.command));
    for (const c of ['doctor', 'fix', 'restore', 'investigate']) expect(used).toContain(c);
  });

  it('names only commands in the registry, each with options from its own --help', () => {
    for (const call of calls) {
      if (call.command === '<any>') continue;
      const command = findCommand(call.command);
      expect(command, `unknown command in: ${call.snippet}`).toBeDefined();
      const usage = help.get(command!.name)!;
      expect(usage).toMatch(/^(Usage: |mcp-watchdog )/);
      const allowed = new Set([...flagsIn(usage), ...flagsIn(globalOptions)]);
      const valueFlags = new Set([...(command!.valueFlags ?? []), '--cwd']);
      let expectValue = false;
      for (const raw of call.tokens) {
        for (const part of raw.replace(/^\[+|\]+$/g, '').split('|')) {
          if (!part || part.includes('<') || part.includes('>') || part === '...') {
            expectValue = false;
            continue;
          }
          if (part.startsWith('-')) {
            const flag = part.split('=')[0]!;
            expect(
              allowed.has(flag),
              `${flag} is not in "${command!.name} --help": ${call.snippet}`,
            ).toBe(true);
            expectValue = valueFlags.has(flag);
            continue;
          }
          if (!expectValue) {
            expect(
              usage,
              `"${part}" is not in "${command!.name} --help": ${call.snippet}`,
            ).toContain(part);
          }
          expectValue = false;
        }
      }
    }
  });

  it('names only options that some --help prints', () => {
    const known = knownFlags();
    for (const s of all) {
      if (/\b(npm|npx -y|uvx|node -e)\b/.test(s) && !PREFIX.test(s)) continue;
      for (const flag of flagsIn(s)) {
        if (flag === '-y' && /\bnpx\b/.test(s) && !PREFIX.test(s)) continue;
        expect(known.has(flag), `${flag} in: ${s}`).toBe(true);
      }
    }
  });

  it('names only env vars the CLI reads', () => {
    const source = fs
      .readdirSync(path.join(ROOT, 'src', 'cli'), { recursive: true })
      .map(String)
      .filter((f) => f.endsWith('.ts'))
      .map((f) => fs.readFileSync(path.join(ROOT, 'src', 'cli', f), 'utf8'))
      .join('\n');
    const text = markdownFiles().map(read).join('\n');
    const named = new Set(text.match(/MCP_WATCHDOG_[A-Z_]+/g) ?? []);
    expect(named.size).toBeGreaterThan(0);
    for (const v of named) expect(source, v).toContain(v);
  });

  it('documents the exit codes and outcomes the contract defines', () => {
    const table = read('references/contract.md');
    const rows = [...table.matchAll(/^\| (\d)\s+\| ([^|]+)\|/gm)].map((m) => ({
      code: Number(m[1]),
      outcomes: [...m[2]!.matchAll(/`([a-z_]+)`/g)].map((o) => o[1]!),
    }));
    expect(rows.map((r) => r.code).sort()).toEqual(
      [...new Set(Object.values(EXIT))].sort((a, b) => a - b),
    );
    const documented = rows.flatMap((r) => r.outcomes.map((o) => [o, r.code] as const));
    expect(Object.fromEntries(documented)).toEqual(OUTCOME_EXIT);
  });

  it('names only document keys the contract has', () => {
    const full: CliDocument = document({
      command: 'doctor',
      outcome: 'approval_required',
      summary: 's',
      checked: 'c',
      version: '0.0.0',
      now: new Date(0),
      findings: [
        finding({
          id: 'x',
          subject: 'x',
          severity: 'fail',
          statement: 's',
          basis: 'observed',
          observed: 'o',
          evidence: ['/summary'],
          source: 'watchdog_probe',
          observedAt: 't',
        }),
      ],
      approval: {
        required: true,
        action: 'start_servers',
        reason: 'r',
        items: [{ name: 'n', detail: 'd', command: 'c', url: 'u', envNames: [], headerNames: [] }],
        command: 'c',
      },
      nextAction: { description: 'd', command: 'c', requiresApproval: true },
      verification: { outcome: 'resolved', method: 'm', at: 't' },
    });
    const roots = Object.keys(full).join('|');
    const dotted = new RegExp(`^(${roots})\\.([A-Za-z]+)(?::|$)`);
    for (const s of all) {
      const m = dotted.exec(s);
      if (!m) continue;
      const value = (full as Record<string, unknown>)[m[1]!];
      const sample = Array.isArray(value) ? value[0] : value;
      expect(Object.keys(sample as object), s).toContain(m[2]);
    }
  });

  it('exit 4 from doctor carries what the skill tells the agent to show', async () => {
    fs.writeFileSync(
      path.join(tmp, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          a: { command: process.execPath, args: ['-e', 'process.exit(0)'], env: { K: 'v' } },
        },
      }),
    );
    const { code, out } = await capture(['doctor', '--json', '--cwd', tmp]);
    const doc = JSON.parse(out) as CliDocument;
    expect(code).toBe(EXIT.approvalRequired);
    expect(doc.approval).toMatchObject({ required: true, action: 'start_servers' });
    expect(doc.approval.items![0]).toMatchObject({ name: 'a', envNames: ['K'] });
    expect(doc.approval.items![0]!.detail).toBeTruthy();
    expect(doc.approval.command).toBe('mcp-watchdog doctor --approve a');
    expect(doc.nextAction).toMatchObject({ requiresApproval: true });
  });
});

describe('skills/mcp-watchdog: secrets stay out', () => {
  const all = markdownFiles().flatMap((f) => snippets(read(f)));

  it('never tells an agent to print env vars, header values or raw config files', () => {
    for (const s of all) {
      expect(s, s).not.toMatch(/\b(printenv|export|set -x)\b|^env\b|\becho\s+\$|\$\{?[A-Z_]{2,}/);
      expect(s, s).not.toMatch(
        /\b(cat|type|less|more|head|tail|jq)\b[^|]*(\.mcp\.json|\.claude\.json)/,
      );
    }
  });

  it('says so in its rules', () => {
    const skill = read('SKILL.md');
    expect(skill).toMatch(/Never print secret values/);
    expect(skill).toMatch(/Never approve on the user's behalf/);
  });
});

describe('skills/mcp-watchdog: shipping', () => {
  it('stays out of the VSIX', () => {
    const ignore = fs.readFileSync(path.join(ROOT, '.vscodeignore'), 'utf8').split(/\r?\n/);
    expect(ignore).toContain('skills/**');
  });

  it('ships every skill file, and only those, in the npm CLI package', () => {
    expect([...SKILL_FILES].sort()).toEqual(skillFiles().map((f) => `skills/mcp-watchdog/${f}`));
    for (const f of SKILL_FILES) expect(PACK_ALLOWLIST).toContain(f);
  });
});
