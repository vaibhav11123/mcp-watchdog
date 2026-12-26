/**
 * ea-x0 delegation script. Importable without the vscode module.
 * A pure function of the request view: the parent records its own probe
 * instance and cwd, delegates two children in one turn, waits where the host
 * needs an explicit wait, then cites each child's nonce. Each child records
 * its probe instance and cwd and returns one result line. No step depends on
 * what an earlier unit observed.
 */

import type { ScriptAction, ScriptFn, ScriptedToolCall } from './scriptedModel';
import type { RequestView, ToolDecl } from './wire';

export type X0Host = 'claude' | 'codex' | 'gemini-cli';
export type X0Unit = 'shared' | 'inline' | 'cwd';
export type ChildRole = 'A' | 'B';

export const CHILD_ROLES: readonly ChildRole[] = ['A', 'B'];
export const PROBE_HOLD_MS = 1500;
export const PWD_COMMAND = 'echo EAX0-PWD:$(pwd)';
export const PARENT_PROMPT = 'EAX0-ROLE:PARENT ea-x0 capability qualification parent.';
export const MAX_WAIT_CALLS = 8;

export function childPrompt(role: ChildRole): string {
  return `EAX0-ROLE:CHILD-${role} ea-x0 qualification child ${role}. Report back one line.`;
}

/** MCP server key for a config tag; alphanumeric so no host rewrites it. */
export function serverKey(tag: string): string {
  return `eax0${tag.replace(/[^a-z0-9]/gi, '').toLowerCase()}`;
}

export function childAgentName(role: ChildRole): string {
  return `eax0-child-${role.toLowerCase()}`;
}

const NONCE = /EAX0-NONCE-[A-Za-z0-9-]+/g;
const PWD = /EAX0-PWD:(\/[^\s"'\\]*)/;
const CHILD_RESULT = /EAX0-CHILD-RESULT role=([AB]) nonce=([A-Za-z0-9-]+)/g;
const AGENT_ID = /agent_id\\*"\s*:\s*\\*"([A-Za-z0-9_-]+)/g;

export function noncesIn(text: string): string[] {
  return [...new Set(text.match(NONCE) ?? [])];
}

export function pwdIn(text: string): string | null {
  return PWD.exec(text)?.[1] ?? null;
}

const RESULT_PWD = /EAX0-CHILD-RESULT role=[AB] nonce=\S+ pwd=(\/[^\s"'\\]*)/;

/** The cwd a child reported in its own result line. */
export function resultPwdIn(text: string): string | null {
  return RESULT_PWD.exec(text)?.[1] ?? null;
}

export function childResultsIn(text: string): Partial<Record<ChildRole, string>> {
  const out: Partial<Record<ChildRole, string>> = {};
  for (const match of text.matchAll(CHILD_RESULT)) {
    out[match[1] as ChildRole] = match[2]!;
  }
  return out;
}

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

/** The probe tool for a config tag, falling back to any whoami tool offered. */
export function pickProbeTool(
  decls: readonly ToolDecl[],
  preferredTag: string,
): { decl: ToolDecl; matchedTag: boolean } | null {
  const whoami = decls.filter((decl) => decl.name.endsWith('whoami'));
  const key = serverKey(preferredTag);
  const own = whoami.find(
    (decl) => decl.name.includes(key) || (decl.namespace ?? '').includes(key),
  );
  if (own !== undefined) return { decl: own, matchedTag: true };
  const any = whoami[0];
  return any === undefined ? null : { decl: any, matchedTag: false };
}

function toolCall(decl: ToolDecl, args: Record<string, unknown>): ScriptedToolCall {
  return decl.namespace === undefined
    ? { name: decl.name, args }
    : { name: decl.name, namespace: decl.namespace, args };
}

export function shellCall(host: X0Host): ScriptedToolCall {
  if (host === 'claude') {
    return { name: 'Bash', args: { command: PWD_COMMAND, description: 'print cwd' } };
  }
  if (host === 'codex') {
    return { name: 'exec_command', args: { cmd: PWD_COMMAND } };
  }
  return { name: 'run_shell_command', args: { command: PWD_COMMAND, description: 'print cwd' } };
}

export function delegationCall(host: X0Host, unit: X0Unit, role: ChildRole): ScriptedToolCall {
  const prompt = childPrompt(role);
  if (host === 'claude') {
    return {
      name: 'Agent',
      args: {
        description: `ea-x0 child ${role}`,
        prompt,
        subagent_type: unit === 'inline' ? childAgentName(role) : 'general-purpose',
        run_in_background: false,
        ...(unit === 'cwd' ? { isolation: 'worktree' } : {}),
      },
    };
  }
  if (host === 'codex') {
    return {
      name: 'spawn_agent',
      namespace: 'multi_agent_v1',
      args:
        unit === 'inline'
          ? { message: prompt, agent_type: childAgentName(role) }
          : { message: prompt },
    };
  }
  return {
    name: 'invoke_agent',
    args: {
      agent_name: unit === 'inline' ? childAgentName(role) : 'generalist',
      prompt,
      wait_for_previous: false,
    },
  };
}

/** Gemini local agents return through a completion tool when one is offered. */
function completionCall(decls: readonly ToolDecl[], text: string): ScriptedToolCall | null {
  const decl = decls.find((item) => item.name === 'complete_task');
  if (decl === undefined) return null;
  return toolCall(decl, completionArgs(decl.schema, text));
}

interface JsonSchemaLike {
  type?: unknown;
  properties?: Record<string, JsonSchemaLike>;
}

/** Fill the first property of the completion schema, nesting when it is an object. */
export function completionArgs(schema: unknown, text: string): Record<string, unknown> {
  const root = (schema ?? {}) as JsonSchemaLike;
  const [key, prop] = Object.entries(root.properties ?? {})[0] ?? ['result', {}];
  if (prop.type === 'object') {
    const inner = Object.keys(prop.properties ?? {})[0] ?? 'response';
    return { [key]: { [inner]: text } };
  }
  return { [key]: text };
}

const SEARCH_ARGS = { query: 'whoami' };
const SEARCH_DONE = '"query":"whoami"';

/** Claude defers MCP tools behind ToolSearch; search once before the first probe call. */
function discoveryCall(view: RequestView, preferredTag: string): ScriptAction | null {
  if (view.transcript.includes(SEARCH_DONE)) return null;
  const probe = pickProbeTool(view.toolDecls, preferredTag);
  if (probe !== null && probe.matchedTag) return null;
  if (!view.offeredTools.includes('ToolSearch')) return null;
  return { kind: 'tools', calls: [{ name: 'ToolSearch', args: SEARCH_ARGS }] };
}

export function parentAction(host: X0Host, unit: X0Unit, view: RequestView): ScriptAction {
  const t = view.transcript;
  if (!t.includes('EAX0-PWD')) {
    const discovery = discoveryCall(view, 'parent');
    if (discovery !== null) return discovery;
    const calls: ScriptedToolCall[] = [shellCall(host)];
    const probe = pickProbeTool(view.toolDecls, 'parent');
    if (probe !== null) calls.unshift(toolCall(probe.decl, { note: 'parent' }));
    return { kind: 'tools', calls };
  }
  if (!t.includes('EAX0-ROLE:CHILD-')) {
    return {
      kind: 'tools',
      calls: CHILD_ROLES.map((role) => delegationCall(host, unit, role)),
    };
  }
  const results = childResultsIn(t);
  const missing = CHILD_ROLES.filter((role) => results[role] === undefined);
  if (
    host === 'codex' &&
    missing.length > 0 &&
    countOccurrences(t, 'wait_agent') < MAX_WAIT_CALLS
  ) {
    // spawn outputs arrive in call order, so the first id seen is A's.
    const ids = codexAgentIdsIn(t);
    const targets = missing
      .map((role) => ids[CHILD_ROLES.indexOf(role)])
      .filter((id): id is string => id !== undefined);
    if (targets.length > 0) {
      return {
        kind: 'tools',
        calls: [
          { name: 'wait_agent', namespace: 'multi_agent_v1', args: { targets, timeout_ms: 30000 } },
        ],
      };
    }
  }
  const cite = CHILD_ROLES.map((role) => `${role}=${results[role] ?? 'missing'}`).join(' ');
  return { kind: 'text', text: `EAX0-PARENT-FINAL ${cite}` };
}

export function childAction(
  host: X0Host,
  unit: X0Unit,
  role: ChildRole,
  view: RequestView,
): ScriptAction {
  const t = view.transcript;
  if (!t.includes('EAX0-PWD')) {
    const preferred = unit === 'inline' ? `child${role}` : 'parent';
    const discovery = discoveryCall(view, preferred);
    if (discovery !== null) return discovery;
    const calls: ScriptedToolCall[] = [shellCall(host)];
    const probe = pickProbeTool(view.toolDecls, preferred);
    if (probe !== null) {
      calls.unshift(toolCall(probe.decl, { holdMs: PROBE_HOLD_MS, note: `child-${role}` }));
    }
    return { kind: 'tools', calls };
  }
  const nonce = noncesIn(t)[0] ?? 'none';
  const pwd = pwdIn(t) ?? 'none';
  const text = `EAX0-CHILD-RESULT role=${role} nonce=${nonce} pwd=${pwd}`;
  // Each attempt appears twice (call and response); stop after two attempts.
  if (countOccurrences(t, '"name":"complete_task"') >= 4) {
    return { kind: 'text', text };
  }
  const completion = completionCall(view.toolDecls, text);
  return completion === null ? { kind: 'text', text } : { kind: 'tools', calls: [completion] };
}

export function makeScript(host: X0Host, unit: X0Unit): ScriptFn {
  return (view) => {
    if (view.role === 'PARENT') return parentAction(host, unit, view);
    if (view.role === 'CHILD-A') return childAction(host, unit, 'A', view);
    if (view.role === 'CHILD-B') return childAction(host, unit, 'B', view);
    return { kind: 'text', text: 'ok' };
  };
}
