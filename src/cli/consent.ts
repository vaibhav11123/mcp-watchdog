import { scrubCredentials } from '../../packages/core/src/redact/credentials';
import { redactArgs, redactionsFromEnv } from '../../packages/core/src/wiretap/redact';
import type { McpServerConfig } from '../config-core';
import { displayUrl } from '../trust';
import { LIMITS, clip, type ApprovalItem } from './contract';
import { UsageError } from './flags';

/**
 * Consent for starting servers (docs/engineering/adrs/0004-cli-contract.md).
 * Reading config files is free. Starting a stdio server or connecting to a
 * remote URL runs the user's command or sends their credentials, so it needs
 * an explicit approval: `--approve`, `MCP_WATCHDOG_APPROVE`, or an answer on
 * an interactive terminal. A request to diagnose does not approve all servers.
 */

export const APPROVE_ENV = 'MCP_WATCHDOG_APPROVE';

export type ApprovalSpec =
  | { readonly kind: 'all' }
  | { readonly kind: 'none' }
  | { readonly kind: 'names'; readonly names: readonly string[] };

export function parseApproveValue(raw: string): ApprovalSpec {
  const words = raw
    .split(',')
    .map((w) => w.trim())
    .filter(Boolean);
  if (words.length === 0) return { kind: 'none' };
  if (words.some((w) => w.toLowerCase() === 'all')) return { kind: 'all' };
  if (words.every((w) => w.toLowerCase() === 'none')) return { kind: 'none' };
  return { kind: 'names', names: words };
}

/** Merges repeated --approve values; `all` wins, `none` adds nothing. */
export function mergeApprovals(specs: readonly ApprovalSpec[]): ApprovalSpec | null {
  if (specs.length === 0) return null;
  if (specs.some((s) => s.kind === 'all')) return { kind: 'all' };
  const names = specs.flatMap((s) => (s.kind === 'names' ? s.names : []));
  return names.length ? { kind: 'names', names: [...new Set(names)] } : { kind: 'none' };
}

/** The servers an approval covers. Naming a server that is not configured is a usage error. */
export function approvedServers(
  spec: ApprovalSpec,
  available: readonly string[],
  command = 'doctor',
): string[] {
  if (spec.kind === 'all') return [...available];
  if (spec.kind === 'none') return [];
  const unknown = spec.names.filter((n) => !available.includes(n));
  if (unknown.length) {
    throw new UsageError(
      `--approve names ${unknown.length === 1 ? 'a server' : 'servers'} not in the config: ${unknown.join(', ')}. Configured: ${available.join(', ') || 'none'}`,
      { helpFor: command },
    );
  }
  return available.filter((n) => spec.names.includes(n));
}

/** What approving a server will do, in words: never env or header values, never URL queries. */
export function describeServer(name: string, config: McpServerConfig): ApprovalItem {
  if (config.type === 'http' || config.type === 'sse') {
    const url = clip(scrubCredentials(displayUrl(config.url)), LIMITS.statementChars);
    const headerNames = Object.keys(config.headers ?? {});
    return {
      name,
      detail:
        `connect (${config.type}) to ${url}` +
        (headerNames.length ? ` with headers ${headerNames.join(', ')}` : ''),
      url,
      ...(headerNames.length ? { headerNames } : {}),
    };
  }
  const env = config.env ?? {};
  const args = redactArgs(config.args ?? [], redactionsFromEnv(env));
  const command = clip(
    scrubCredentials([config.command, ...args].join(' ')),
    LIMITS.statementChars,
  );
  const envNames = Object.keys(env);
  return {
    name,
    detail: `start: ${command}` + (envNames.length ? ` (env ${envNames.join(', ')})` : ''),
    command,
    ...(envNames.length ? { envNames } : {}),
  };
}

/**
 * Reads one answer to the approval question: `all`/`y`, `none`/`n`/empty, or
 * names and list numbers separated by commas. Null when the answer names
 * something that is not on the list.
 */
export function parseAnswer(answer: string, names: readonly string[]): string[] | null {
  const a = answer.trim().toLowerCase();
  if (a === 'all' || a === 'a' || a === 'y' || a === 'yes') return [...names];
  if (a === '' || a === 'none' || a === 'n' || a === 'no') return [];
  const picked = new Set<string>();
  for (const word of answer.split(',').map((w) => w.trim())) {
    if (!word) continue;
    const n = Number(word);
    if (Number.isInteger(n) && n >= 1 && n <= names.length) picked.add(names[n - 1]!);
    else if (names.includes(word)) picked.add(word);
    else return null;
  }
  return names.filter((n) => picked.has(n));
}

export function approvalQuestion(items: readonly ApprovalItem[], source: string): string {
  const width = Math.max(...items.map((i) => i.name.length));
  const list = items
    .map((i, k) => `  ${String(k + 1).padStart(2)}. ${i.name.padEnd(width)}  ${i.detail}`)
    .join('\n');
  return (
    `Watchdog found ${items.length} MCP server${items.length === 1 ? '' : 's'} in ${source}.\n` +
    'Checking a server starts it on this machine, or connects to it with your configured credentials:\n\n' +
    `${list}\n\n` +
    'Check which servers? all, none, or names/numbers separated by commas [none]: '
  );
}

/** Asks on the terminal until the answer is understood (at most three times). */
export async function askApproval(
  ask: (q: string) => Promise<string>,
  items: readonly ApprovalItem[],
  source: string,
): Promise<string[]> {
  const names = items.map((i) => i.name);
  let question = approvalQuestion(items, source);
  for (let attempt = 0; attempt < 3; attempt++) {
    const picked = parseAnswer(await ask(question), names);
    if (picked) return picked;
    question = `Not on the list. Type all, none, or names/numbers from 1 to ${names.length}: `;
  }
  return [];
}
