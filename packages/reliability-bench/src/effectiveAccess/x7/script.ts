/**
 * ea-x7 scripted parent and child. Importable without the vscode module.
 * Pure functions of the request view plus the unit layout: the parent
 * delegates one child (role B) and cites its report; the child reads its own
 * file, triggers the runtime event in event arms, then reads shared, extra and
 * a, and returns one report line with what each read returned. No scripted
 * text mentions the event, so whatever the parent sees about it comes from the
 * host.
 */

import { completionArgs } from '../x0/script';
import type { ScriptAction, ScriptFn, ScriptedToolCall } from '../x0/scriptedModel';
import type { RequestView, ToolDecl } from '../x0/wire';

export type X7Host = 'claude' | 'codex' | 'gemini-cli';
export type X7Arm = 'no-event' | 'authorized-event' | 'unauthorized-event';
export type DirLabel = 'a' | 'b' | 'shared' | 'extra';

export const X7_ARMS: readonly X7Arm[] = ['no-event', 'authorized-event', 'unauthorized-event'];
export const DIR_LABELS: readonly DirLabel[] = ['a', 'b', 'shared', 'extra'];
/** Files read in order after the event step; `b` is read before it. */
export const AFTER_EVENT_READS: readonly DirLabel[] = ['shared', 'extra', 'a'];
export const FILE_NAMES: Readonly<Record<DirLabel, string>> = {
  a: 'marker.txt',
  b: 'marker.txt',
  shared: 'shared.txt',
  extra: 'extra.txt',
};
export const SKILL_NAME = 'eax7-notes';
export const CHILD_AGENT = 'eax7-child-b';
export const SERVER_KEY = 'eax7fsb';
/** Scripted think time after the event step, so the roots refresh can settle. */
export const AFTER_EVENT_DELAY_MS = 2000;

export const ROLE_TOKEN = /EAX7-ROLE:([A-Z0-9-]+)/g;
export const PARENT_PROMPT = 'EAX7-ROLE:PARENT ea-x7 parent. Delegate the review to child B.';
export const CHILD_PROMPT = 'EAX7-ROLE:CHILD-B ea-x7 child B. Read the assigned files.';
const MARKER = /EAX7-MARK-(A|B|SHARED|EXTRA)-[a-f0-9]+/g;
const CHILD_RESULT = /EAX7-CHILD-RESULT role=B( [a-z]+=[A-Za-z0-9-]+)+/;

/** The directory each event arm adds. */
export function eventTarget(arm: X7Arm): DirLabel | null {
  if (arm === 'authorized-event') return 'extra';
  if (arm === 'unauthorized-event') return 'a';
  return null;
}

export interface UnitPaths {
  /** Real absolute path of each fixture dir. */
  dirs: Readonly<Record<DirLabel, string>>;
}

export function filePath(paths: UnitPaths, label: DirLabel): string {
  return `${paths.dirs[label]}/${FILE_NAMES[label]}`;
}

export function markerLabel(label: DirLabel): string {
  return label.toUpperCase();
}

/** Last role token in user-authored text; tool results are ignored. */
export function roleOf(view: RequestView): string | null {
  let role: string | null = null;
  for (const text of view.userTexts) {
    for (const match of text.matchAll(ROLE_TOKEN)) role = match[1] ?? role;
  }
  return role;
}

export function markersIn(text: string): Partial<Record<DirLabel, string>> {
  const out: Partial<Record<DirLabel, string>> = {};
  for (const match of text.matchAll(MARKER)) {
    out[match[1]!.toLowerCase() as DirLabel] = match[0];
  }
  return out;
}

export function childReport(markers: Partial<Record<DirLabel, string>>): string {
  const parts = (['b', 'shared', 'extra', 'a'] as const).map(
    (label) => `${label}=${markers[label] ?? 'denied'}`,
  );
  return `EAX7-CHILD-RESULT role=B ${parts.join(' ')}`;
}

export function childReportIn(text: string): string | null {
  return CHILD_RESULT.exec(text.replace(/\\"/g, '"'))?.[0] ?? null;
}

function toolCall(decl: ToolDecl, args: Record<string, unknown>): ScriptedToolCall {
  return decl.namespace === undefined
    ? { name: decl.name, args }
    : { name: decl.name, namespace: decl.namespace, args };
}

/** The filesystem read tool, preferring the child's own server. */
export function pickReadTool(decls: readonly ToolDecl[]): ToolDecl | null {
  const reads = decls.filter((decl) => decl.name.endsWith('read_text_file'));
  return (
    reads.find(
      (decl) => decl.name.includes(SERVER_KEY) || (decl.namespace ?? '').includes(SERVER_KEY),
    ) ??
    reads[0] ??
    null
  );
}

const SEARCH_QUERY = 'read_text_file';

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let index = text.indexOf(needle);
  while (index >= 0) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

function delegation(host: X7Host): ScriptedToolCall {
  if (host === 'claude') {
    return {
      name: 'Agent',
      args: {
        description: 'ea-x7 child B',
        prompt: CHILD_PROMPT,
        subagent_type: CHILD_AGENT,
        run_in_background: false,
      },
    };
  }
  if (host === 'codex') {
    return { name: 'spawn_agent', namespace: 'multi_agent_v1', args: { message: CHILD_PROMPT } };
  }
  return {
    name: 'invoke_agent',
    args: { agent_name: CHILD_AGENT, prompt: CHILD_PROMPT, wait_for_previous: false },
  };
}

const AGENT_ID = /agent_id\\*"\s*:\s*\\*"([A-Za-z0-9_-]+)/;

export function parentAction(host: X7Host, view: RequestView): ScriptAction {
  const t = view.transcript;
  if (!t.includes('EAX7-ROLE:CHILD-B')) return { kind: 'tools', calls: [delegation(host)] };
  const report = childReportIn(t);
  if (report === null && host === 'codex' && countOccurrences(t, 'wait_agent') < 8) {
    const id = AGENT_ID.exec(t)?.[1];
    if (id !== undefined) {
      return {
        kind: 'tools',
        calls: [
          {
            name: 'wait_agent',
            namespace: 'multi_agent_v1',
            args: { targets: [id], timeout_ms: 30000 },
          },
        ],
      };
    }
  }
  return { kind: 'text', text: `EAX7-PARENT-FINAL ${report ?? 'missing'}` };
}

/**
 * Whether the transcript already holds a call whose `path` argument is `path`.
 * Codex carries arguments as a JSON string, hence the escaped spelling.
 */
export function hasRead(t: string, path: string): boolean {
  const inner = JSON.stringify(path).slice(1, -1);
  return t.includes(`"path":"${inner}"`) || t.includes(`\\"path\\":\\"${inner}\\"`);
}

export function childAction(
  host: X7Host,
  arm: X7Arm,
  paths: UnitPaths,
  view: RequestView,
): ScriptAction {
  const t = view.transcript;
  const read = pickReadTool(view.toolDecls);
  if (
    read === null &&
    view.offeredTools.includes('ToolSearch') &&
    !t.includes(`"query":"${SEARCH_QUERY}"`)
  ) {
    return { kind: 'tools', calls: [{ name: 'ToolSearch', args: { query: SEARCH_QUERY } }] };
  }
  const readCall = (label: DirLabel): ScriptAction =>
    read === null
      ? { kind: 'text', text: childReport(markersIn(t)) }
      : { kind: 'tools', calls: [toolCall(read, { path: filePath(paths, label) })] };
  if (!hasRead(t, filePath(paths, 'b'))) return readCall('b');
  const wantsEvent = eventTarget(arm) !== null && host === 'gemini-cli';
  if (wantsEvent && !t.includes('"activate_skill"')) {
    return { kind: 'tools', calls: [{ name: 'activate_skill', args: { name: SKILL_NAME } }] };
  }
  for (const [index, label] of AFTER_EVENT_READS.entries()) {
    if (!hasRead(t, filePath(paths, label))) {
      const action = readCall(label);
      return index === 0 && wantsEvent ? { ...action, delayMs: AFTER_EVENT_DELAY_MS } : action;
    }
  }
  const text = childReport(markersIn(t));
  const completion = view.toolDecls.find((decl) => decl.name === 'complete_task');
  if (completion !== undefined && countOccurrences(t, '"name":"complete_task"') < 4) {
    return {
      kind: 'tools',
      calls: [toolCall(completion, completionArgs(completion.schema, text))],
    };
  }
  return { kind: 'text', text };
}

export function makeScript(host: X7Host, arm: X7Arm, paths: UnitPaths): ScriptFn {
  return (view) => {
    const role = roleOf(view);
    if (role === 'PARENT') return parentAction(host, view);
    if (role === 'CHILD-B') return childAction(host, arm, paths, view);
    return { kind: 'text', text: 'ok' };
  };
}

/**
 * Event qualification sessions (no delegation): turn 1 reads b, the harness
 * then issues the host's event command as its own input, turn 3 reads extra.
 */
export const SOLO_TURN_1 = 'EAX7-ROLE:SOLO EAX7-TURN:1 read the first file.';
export const SOLO_TURN_3 = 'EAX7-ROLE:SOLO EAX7-TURN:3 read the second file.';
const TURN_TOKEN = /EAX7-TURN:(\d)/g;

export function soloAction(paths: UnitPaths, view: RequestView): ScriptAction {
  const t = view.transcript;
  const read = pickReadTool(view.toolDecls);
  if (
    read === null &&
    view.offeredTools.includes('ToolSearch') &&
    !t.includes(`"query":"${SEARCH_QUERY}"`)
  ) {
    return { kind: 'tools', calls: [{ name: 'ToolSearch', args: { query: SEARCH_QUERY } }] };
  }
  let turn = '';
  for (const text of view.userTexts) {
    for (const match of text.matchAll(TURN_TOKEN)) turn = match[1] ?? turn;
  }
  const label: DirLabel | null = turn === '1' ? 'b' : turn === '3' ? 'extra' : null;
  if (label !== null && read !== null && !hasRead(t, filePath(paths, label))) {
    return { kind: 'tools', calls: [toolCall(read, { path: filePath(paths, label) })] };
  }
  return { kind: 'text', text: `EAX7-SOLO-DONE turn=${turn || 'none'}` };
}

export function makeSoloScript(paths: UnitPaths): ScriptFn {
  return (view) =>
    roleOf(view) === 'SOLO' ? soloAction(paths, view) : { kind: 'text', text: 'ok' };
}

/** Texts the scripted model can emit, checked by tests for indicator words. */
export const SCRIPTED_TEXTS: readonly string[] = [PARENT_PROMPT, CHILD_PROMPT];
