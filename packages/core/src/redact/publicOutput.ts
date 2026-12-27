/**
 * Public-output redaction and scanning. Importable without the vscode module.
 *
 * The redactor rewrites machine-specific values into labels before anything
 * enters a publish set: workspace, home and temp paths become `[workspace]`,
 * `~` and `[tmp]`; boot ids, hostnames, machine-id hashes, PIDs, UUIDs and
 * bare 64-hex ids become per-kind ordinals (`boot-1`, `host-1`, `machine-1`,
 * `pid-1`, `uuid-1`, `id64-1`). Ordinals are assigned in first-seen order by
 * one redactor instance, so equal inputs keep equal labels across files and
 * the output is deterministic.
 *
 * Content digests stay verifiable: write them as SRI (`sha256-<base64>`) or
 * as `sha256:<hex>`; both pass the scan.
 *
 * The scan flags `/agent/`, `/home/`, `/Users/`, UUIDs and bare 64-hex ids,
 * and reports kinds and line numbers, never the matched text.
 */

import fs from 'node:fs';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

export type OrdinalKind = 'boot' | 'host' | 'machine' | 'pid' | 'uuid' | 'id64';

export interface RedactionContext {
  workspaceRoots?: readonly string[];
  homeDirs?: readonly string[];
  tempDirs?: readonly string[];
  bootIds?: readonly string[];
  hostnames?: readonly string[];
  machineIdSha256s?: readonly string[];
}

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX64 = /(?<![0-9A-Fa-f])[0-9A-Fa-f]{64}(?![0-9A-Fa-f])/g;
const DIGEST_LABEL = 'sha256:';
const JSON_PID = /"(pid|ppid|pgid|[a-z][A-Za-z0-9]*Pid)"(\s*:\s*)(\d+)\b/g;
const PROSE_PID = /\b(?:pid|ppid|pgid)\s*[=:]?\s*(\d+)\b/gi;
const PID_KEY = /^(?:pid|ppid|pgid|[a-z][A-Za-z0-9]*Pid)$/;
const SEGMENT = String.raw`[^/\\\s"'<>]*`;
const HOME_PATH = new RegExp(String.raw`/home/${SEGMENT}`, 'g');
const USERS_PATH = new RegExp(String.raw`/Users/${SEGMENT}`, 'g');
const WINDOWS_USERS_PATH = new RegExp(
  String.raw`[A-Za-z]:(?:\\\\|\\|/)Users(?:\\\\|\\|/)[^/\\\s"'<>]*`,
  'g',
);
const AGENT_PATH = /\/agent\//g;
const IDENTITY_KEYS: Readonly<Record<string, OrdinalKind>> = {
  bootId: 'boot',
  hostname: 'host',
  machineIdSha256: 'machine',
};
const JSON_IDENTITY = /"(bootId|hostname|machineIdSha256)"(\s*:\s*)"([^"\\]*)"/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * A hostname is replaced as a bare token only when it cannot be an ordinary
 * word (a short name like `cursor` would rewrite prose); identity fields are
 * always labelled.
 */
function distinctiveHostname(value: string): boolean {
  return value.length >= 8 && /[0-9]/.test(value) && /[A-Za-z]/.test(value);
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function pathSpellings(value: string): string[] {
  const forms = new Set<string>();
  for (const base of [value, realpathOr(value)]) {
    if (base.length < 2) {
      continue;
    }
    const trimmed = base.replace(/[\\/]+$/, '');
    forms.add(trimmed);
    forms.add(trimmed.replace(/\\/g, '/'));
    forms.add(trimmed.replace(/\\/g, '\\\\'));
    try {
      forms.add(pathToFileURL(trimmed).href);
    } catch {
      // Not a path a file URL can express.
    }
  }
  return [...forms].filter((form) => form.length >= 2);
}

/** Boot and machine ids, where the platform has them; the lab reads them from /etc and /proc. */
export interface MachineIds {
  readonly bootId: string;
  readonly machineIdSha256: string;
}

/** Redaction context for the machine running this process. */
export function liveRedactionContext(
  workspaceRoots: readonly string[] = [],
  readIds?: () => MachineIds,
): RedactionContext {
  const context: RedactionContext = {
    workspaceRoots,
    homeDirs: [os.homedir()],
    tempDirs: [os.tmpdir()],
    hostnames: [os.hostname()],
  };
  if (!readIds) return context;
  try {
    const identity = readIds();
    context.bootIds = [identity.bootId];
    context.machineIdSha256s = [identity.machineIdSha256];
  } catch {
    // No /etc/machine-id or boot_id on this platform; the generic rules still apply.
  }
  return context;
}

export class PublicRedactor {
  private readonly ordinals = new Map<OrdinalKind, Map<string, string>>();
  private readonly pathPairs: Array<[string, string]> = [];
  private readonly identityPairs: Array<[string, OrdinalKind]> = [];
  private readonly hostnames: string[] = [];

  constructor(context: RedactionContext = {}) {
    const addPaths = (values: readonly string[] | undefined, label: string): void => {
      for (const value of values ?? []) {
        for (const form of pathSpellings(value)) {
          this.pathPairs.push([form, label]);
        }
      }
    };
    addPaths(context.workspaceRoots, '[workspace]');
    addPaths(context.tempDirs, '[tmp]');
    addPaths(context.homeDirs, '~');
    this.pathPairs.sort((a, b) => b[0].length - a[0].length);
    for (const value of context.bootIds ?? []) {
      this.identityPairs.push([value, 'boot']);
      this.label('boot', value);
    }
    for (const value of context.machineIdSha256s ?? []) {
      this.identityPairs.push([value, 'machine']);
      this.label('machine', value);
    }
    for (const value of context.hostnames ?? []) {
      this.label('host', value);
      if (distinctiveHostname(value)) {
        this.hostnames.push(value);
      }
    }
  }

  /** Stable ordinal label for one raw value of one kind. */
  label(kind: OrdinalKind, raw: string): string {
    let byValue = this.ordinals.get(kind);
    if (!byValue) {
      byValue = new Map();
      this.ordinals.set(kind, byValue);
    }
    const key = kind === 'uuid' || kind === 'id64' ? raw.toLowerCase() : raw;
    let label = byValue.get(key);
    if (!label) {
      label = `${kind}-${byValue.size + 1}`;
      byValue.set(key, label);
    }
    return label;
  }

  text(input: string): string {
    let out = input;
    for (const [value, label] of this.pathPairs) {
      if (out.includes(value)) {
        out = out.replace(new RegExp(`${escapeRegExp(value)}(?![A-Za-z0-9_.-])`, 'g'), label);
      }
    }
    for (const [value, kind] of this.identityPairs) {
      if (out.includes(value)) {
        out = out.split(value).join(this.label(kind, value));
      }
    }
    out = out.replace(
      JSON_IDENTITY,
      (_match, key: string, sep: string, raw: string) =>
        `"${key}"${sep}"${this.label(IDENTITY_KEYS[key]!, raw)}"`,
    );
    for (const hostname of this.hostnames) {
      out = out.replace(
        new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(hostname)}(?![A-Za-z0-9_-])`, 'g'),
        this.label('host', hostname),
      );
    }
    out = out
      .replace(WINDOWS_USERS_PATH, '~')
      .replace(HOME_PATH, '~')
      .replace(USERS_PATH, '~')
      .replace(AGENT_PATH, '[agent]/');
    out = out.replace(UUID, (match) => this.label('uuid', match));
    out = out.replace(HEX64, (match, offset: number, whole: string) =>
      whole.slice(Math.max(0, offset - DIGEST_LABEL.length), offset).toLowerCase() === DIGEST_LABEL
        ? match
        : this.label('id64', match),
    );
    out = out.replace(
      JSON_PID,
      (_match, key: string, sep: string, pid: string) =>
        `"${key}"${sep}"${this.label('pid', pid)}"`,
    );
    out = out.replace(PROSE_PID, (_match, pid: string) => this.label('pid', pid));
    return out;
  }

  /** Deep copy of a JSON value with every string, PID and identity field redacted. */
  value<T>(input: T): T {
    return this.visit(input, undefined) as T;
  }

  private visit(input: unknown, key: string | undefined): unknown {
    if (typeof input === 'number' && key !== undefined && PID_KEY.test(key)) {
      return this.label('pid', String(input));
    }
    if (typeof input === 'string') {
      if (key === 'bootId') {
        return this.label('boot', input);
      }
      if (key === 'hostname') {
        return this.label('host', input);
      }
      if (key === 'machineIdSha256') {
        return this.label('machine', input);
      }
      if (key !== undefined && PID_KEY.test(key) && /^\d+$/.test(input)) {
        return this.label('pid', input);
      }
      return this.text(input);
    }
    if (Array.isArray(input)) {
      return input.map((item) => this.visit(item, undefined));
    }
    if (typeof input === 'object' && input !== null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
        out[this.text(k)] = this.visit(v, k);
      }
      return out;
    }
    return input;
  }
}

export type PublicLeakKind = 'agent-path' | 'home-path' | 'users-path' | 'uuid' | 'hex64';

export interface PublicLeak {
  kind: PublicLeakKind;
  line: number;
}

const LEAK_PATTERNS: ReadonlyArray<[PublicLeakKind, RegExp]> = [
  ['agent-path', /\/agent\//g],
  ['home-path', /\/home\//g],
  ['users-path', /\/Users\/|\\Users\\/g],
  ['uuid', UUID],
  ['hex64', HEX64],
];

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < offset; i = text.indexOf('\n', i + 1)) {
    line += 1;
  }
  return line;
}

/** Every machine-identifying spelling in `text`, by kind and line. */
export function scanPublicText(text: string): PublicLeak[] {
  const leaks: PublicLeak[] = [];
  for (const [kind, pattern] of LEAK_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags);
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      if (
        kind === 'hex64' &&
        text.slice(Math.max(0, m.index - DIGEST_LABEL.length), m.index).toLowerCase() ===
          DIGEST_LABEL
      ) {
        continue;
      }
      leaks.push({ kind, line: lineAt(text, m.index) });
    }
  }
  return leaks.sort((a, b) => a.line - b.line || a.kind.localeCompare(b.kind));
}

/** Scans bytes as latin1 so binary media are checked for the same ASCII spellings. */
export function scanPublicFile(absPath: string): PublicLeak[] {
  return scanPublicText(fs.readFileSync(absPath).toString('latin1'));
}

/** Counts by kind and the first line, e.g. `2 uuid, 1 home-path (first at line 4)`. */
export function summarizeLeaks(leaks: readonly PublicLeak[]): string {
  if (leaks.length === 0) {
    return 'clean';
  }
  const counts = new Map<PublicLeakKind, number>();
  for (const leak of leaks) {
    counts.set(leak.kind, (counts.get(leak.kind) ?? 0) + 1);
  }
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([kind, count]) => `${count} ${kind}`);
  const first = Math.min(...leaks.map((leak) => leak.line));
  return `${parts.join(', ')} (first at line ${first})`;
}
