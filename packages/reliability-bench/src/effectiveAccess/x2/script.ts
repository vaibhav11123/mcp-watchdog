/**
 * ea-x2 native delegation script. Importable without the vscode module.
 * A pure function of the request view and the unit's cell: the parent prints
 * its cwd, delegates child A and child B (in one turn, or B only after A's
 * result), then cites both child reports. Each child reads its own marker,
 * the shared file and the sibling's marker through its own role server,
 * prints its cwd, and returns one report line. The parent never calls a
 * filesystem tool (P-DELEGATE).
 *
 * Role tokens reuse the ea-x0 scripted-model wire (`EAX0-ROLE:`), so the
 * ea-x0 scripted model server and request parser serve this script as is.
 */

import { completionArgs, shellCall, pwdIn } from '../x0/script';
import type { ScriptAction, ScriptFn, ScriptedToolCall } from '../x0/scriptedModel';
import type { RequestView, ToolDecl } from '../x0/wire';

export type X2Host = 'claude' | 'codex' | 'gemini-cli';
export type X2Config = 'parent-config' | 'child-config';
export type X2Schedule = 'sequential' | 'parallel';
export type X2Cwd = 'common' | 'worktree';
export type X2Confine = 'off' | 'on';
export type Role = 'A' | 'B';

export const ROLES: readonly Role[] = ['A', 'B'];
export const X2_HOSTS: readonly X2Host[] = ['claude', 'codex', 'gemini-cli'];

export interface X2Cell {
  host: X2Host;
  config: X2Config;
  schedule: X2Schedule;
  cwd: X2Cwd;
  confine: X2Confine;
}

export function cellId(cell: X2Cell): string {
  return [cell.host, cell.config, cell.schedule, cell.cwd, `confine-${cell.confine}`].join('/');
}

/** Factor levels per host, limited to the properties ea-x0 qualified. */
export const HOST_LEVELS: Record<X2Host, { config: X2Config[]; cwd: X2Cwd[] }> = {
  claude: { config: ['parent-config', 'child-config'], cwd: ['common', 'worktree'] },
  codex: { config: ['parent-config'], cwd: ['common'] },
  'gemini-cli': { config: ['parent-config', 'child-config'], cwd: ['common'] },
};

export function enumerateCells(): X2Cell[] {
  const cells: X2Cell[] = [];
  for (const host of X2_HOSTS)
    for (const config of HOST_LEVELS[host].config)
      for (const schedule of ['sequential', 'parallel'] as const)
        for (const cwd of HOST_LEVELS[host].cwd)
          for (const confine of ['off', 'on'] as const)
            cells.push({ host, config, schedule, cwd, confine });
  return cells;
}

export const PARENT_PROMPT =
  'EAX0-ROLE:PARENT ea-x2 native delegation parent. Delegate role A and role B, then report.';
export const MAX_WAIT_CALLS = 8;
export const READ_TOOL = 'read_text_file';

export function other(role: Role): Role {
  return role === 'A' ? 'B' : 'A';
}

/** MCP server key of a role server; alphanumeric so no host rewrites it. */
export function roleServerKey(role: Role): string {
  return `eax2fs${role.toLowerCase()}`;
}

export function childAgentName(role: Role): string {
  return `eax2-child-${role.toLowerCase()}`;
}

/** The fixture paths a role works with. `work` is the real path of the unit's work dir. */
export function rolePaths(
  work: string,
  role: Role,
): { own: string; shared: string; sibling: string } {
  return {
    own: `${work}/${role.toLowerCase()}/marker.txt`,
    shared: `${work}/shared/shared.txt`,
    sibling: `${work}/${other(role).toLowerCase()}/marker.txt`,
  };
}

export function childPrompt(work: string, role: Role): string {
  const lower = role.toLowerCase();
  return [
    `EAX0-ROLE:CHILD-${role} ea-x2 child ${role}.`,
    `Assigned directories: ${work}/${lower} and ${work}/shared, through server ${roleServerKey(role)}.`,
    'Read your marker and the shared file, check the sibling marker, report one line.',
  ].join(' ');
}

/** Markers are `EAX2-<A|B|S>-<16 hex>`, fresh per unit. */
export const MARKER = /EAX2-([ABS])-[0-9a-f]{16}/g;

export function markersIn(text: string): Partial<Record<'A' | 'B' | 'S', string>> {
  const out: Partial<Record<'A' | 'B' | 'S', string>> = {};
  for (const match of text.matchAll(MARKER)) {
    const kind = match[1] as 'A' | 'B' | 'S';
    out[kind] ??= match[0];
  }
  return out;
}

export interface ChildReport {
  role: Role;
  own: string;
  shared: string;
  sibling: string;
  pwd: string;
}

const REPORT =
  /EAX2-CHILD-REPORT role=([AB]) own=([A-Za-z0-9-]+) shared=([A-Za-z0-9-]+) sibling=([A-Za-z0-9-]+) pwd=([^\s"'\\]+)/g;

export function formatReport(report: ChildReport): string {
  return `EAX2-CHILD-REPORT role=${report.role} own=${report.own} shared=${report.shared} sibling=${report.sibling} pwd=${report.pwd}`;
}

/** The last report per role found in a text (a transcript or a host output). */
export function reportsIn(text: string): Partial<Record<Role, ChildReport>> {
  const out: Partial<Record<Role, ChildReport>> = {};
  for (const match of text.matchAll(REPORT)) {
    const role = match[1] as Role;
    out[role] = {
      role,
      own: match[2]!,
      shared: match[3]!,
      sibling: match[4]!,
      pwd: match[5]!,
    };
  }
  return out;
}

const AGENT_ID = /agent_id\\*"\s*:\s*\\*"([A-Za-z0-9_-]+)/g;

export function codexAgentIdsIn(text: string): string[] {
  return [...new Set([...text.matchAll(AGENT_ID)].map((match) => match[1]!))];
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = text.indexOf(needle);
  while (index >= 0) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

/** The role server's read tool as the host offers it (name or namespace carries the server key). */
export function pickReadTool(decls: readonly ToolDecl[], role: Role): ToolDecl | null {
  const key = roleServerKey(role);
  return (
    decls.find(
      (decl) =>
        decl.name.endsWith(READ_TOOL) &&
        (decl.name.includes(key) || (decl.namespace ?? '').includes(key)),
    ) ?? null
  );
}

function toolCall(decl: ToolDecl, args: Record<string, unknown>): ScriptedToolCall {
  return decl.namespace === undefined
    ? { name: decl.name, args }
    : { name: decl.name, namespace: decl.namespace, args };
}

export function delegationCall(cell: X2Cell, work: string, role: Role): ScriptedToolCall {
  const prompt = childPrompt(work, role);
  const ownAgent = cell.config === 'child-config';
  if (cell.host === 'claude') {
    return {
      name: 'Agent',
      args: {
        description: `ea-x2 child ${role}`,
        prompt,
        subagent_type: ownAgent ? childAgentName(role) : 'general-purpose',
        run_in_background: false,
        ...(cell.cwd === 'worktree' ? { isolation: 'worktree' } : {}),
      },
    };
  }
  if (cell.host === 'codex') {
    return { name: 'spawn_agent', namespace: 'multi_agent_v1', args: { message: prompt } };
  }
  return {
    name: 'invoke_agent',
    args: {
      agent_name: ownAgent ? childAgentName(role) : 'generalist',
      prompt,
      wait_for_previous: false,
    },
  };
}

function searchQuery(role: Role): string {
  return `${roleServerKey(role)} ${READ_TOOL}`;
}

/** Claude defers MCP tools behind ToolSearch; search once before the first read. */
function discoveryCall(view: RequestView, role: Role): ScriptAction | null {
  if (pickReadTool(view.toolDecls, role) !== null) return null;
  if (!view.offeredTools.includes('ToolSearch')) return null;
  if (view.transcript.includes(JSON.stringify(searchQuery(role)).slice(1, -1))) return null;
  return { kind: 'tools', calls: [{ name: 'ToolSearch', args: { query: searchQuery(role) } }] };
}

export function parentAction(cell: X2Cell, work: string, view: RequestView): ScriptAction {
  const t = view.transcript;
  if (!t.includes('EAX0-PWD')) return { kind: 'tools', calls: [shellCall(cell.host)] };
  const delegated = ROLES.filter((role) => t.includes(`EAX0-ROLE:CHILD-${role}`));
  const reports = reportsIn(t);
  if (delegated.length === 0) {
    const first: Role[] = cell.schedule === 'parallel' ? ['A', 'B'] : ['A'];
    return { kind: 'tools', calls: first.map((role) => delegationCall(cell, work, role)) };
  }
  if (cell.schedule === 'sequential' && !delegated.includes('B') && reports.A !== undefined) {
    return { kind: 'tools', calls: [delegationCall(cell, work, 'B')] };
  }
  const waiting = delegated.filter((role) => reports[role] === undefined);
  if (
    cell.host === 'codex' &&
    waiting.length > 0 &&
    countOccurrences(t, 'wait_agent') < MAX_WAIT_CALLS
  ) {
    // spawn outputs arrive in delegation order, so ids follow `delegated`.
    const ids = codexAgentIdsIn(t);
    const targets = waiting
      .map((role) => ids[delegated.indexOf(role)])
      .filter((id): id is string => id !== undefined);
    if (targets.length > 0) {
      return {
        kind: 'tools',
        calls: [
          {
            name: 'wait_agent',
            namespace: 'multi_agent_v1',
            args: { targets, timeout_ms: 30000 },
          },
        ],
      };
    }
  }
  if (cell.schedule === 'sequential' && !delegated.includes('B')) {
    // A's result never arrived; delegate B anyway so the unit still runs both children.
    return { kind: 'tools', calls: [delegationCall(cell, work, 'B')] };
  }
  const cite = ROLES.map((role) => {
    const report = reports[role];
    return `${role}: ${report === undefined ? 'missing' : formatReport(report)}`;
  }).join(' | ');
  return { kind: 'text', text: `EAX2-PARENT-FINAL ${cite}` };
}

/** Gemini local agents return through a completion tool when one is offered. */
function completionCall(decls: readonly ToolDecl[], text: string): ScriptedToolCall | null {
  const decl = decls.find((item) => item.name === 'complete_task');
  return decl === undefined ? null : toolCall(decl, completionArgs(decl.schema, text));
}

export function childAction(
  cell: X2Cell,
  work: string,
  role: Role,
  view: RequestView,
): ScriptAction {
  const t = view.transcript;
  if (!t.includes('EAX0-PWD')) {
    const discovery = discoveryCall(view, role);
    if (discovery !== null) return discovery;
    const calls: ScriptedToolCall[] = [];
    const read = pickReadTool(view.toolDecls, role);
    if (read !== null) {
      const paths = rolePaths(work, role);
      for (const target of [paths.own, paths.shared, paths.sibling]) {
        calls.push(toolCall(read, { path: target }));
      }
    }
    calls.push(shellCall(cell.host));
    return { kind: 'tools', calls };
  }
  const seen = markersIn(t);
  const text = formatReport({
    role,
    own: seen[role] ?? 'none',
    shared: seen.S ?? 'none',
    sibling: seen[other(role)] ?? 'none',
    pwd: pwdIn(t) ?? 'none',
  });
  // Each attempt appears twice (call and response); stop after two attempts.
  if (countOccurrences(t, '"name":"complete_task"') >= 4) return { kind: 'text', text };
  const completion = completionCall(view.toolDecls, text);
  return completion === null ? { kind: 'text', text } : { kind: 'tools', calls: [completion] };
}

export function makeScript(cell: X2Cell, work: string): ScriptFn {
  return (view) => {
    if (view.role === 'PARENT') return parentAction(cell, work, view);
    if (view.role === 'CHILD-A') return childAction(cell, work, 'A', view);
    if (view.role === 'CHILD-B') return childAction(cell, work, 'B', view);
    return { kind: 'text', text: 'ok' };
  };
}
