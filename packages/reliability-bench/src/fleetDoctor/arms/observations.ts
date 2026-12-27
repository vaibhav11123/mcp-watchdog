/**
 * Reading diagnostic tool results the way an arm sees them: the JSON text of
 * a tool result, nothing from the engine's memory. Shared by the D0 executor
 * and the scripted model. Importable without the vscode module.
 */

export type ProducerTool =
  | 'probe_process'
  | 'inspect_handshake'
  | 'inspect_catalog'
  | 'inspect_access';

export const PRODUCER_TOOLS: readonly ProducerTool[] = [
  'probe_process',
  'inspect_handshake',
  'inspect_catalog',
  'inspect_access',
];

export interface ObservationView {
  readonly observation_id: string;
  readonly connection_id: string;
  readonly kind: string;
  readonly observed_at_ms: number;
  readonly facts: Record<string, unknown>;
}

/** The observation in a producer tool's result, or null for an error or another tool. */
export function observationOf(text: string): ObservationView | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const o = (parsed as { observation?: unknown } | null)?.observation as
    | Partial<ObservationView>
    | undefined;
  if (!o || typeof o.observation_id !== 'string' || typeof o.connection_id !== 'string')
    return null;
  return {
    observation_id: o.observation_id,
    connection_id: o.connection_id,
    kind: typeof o.kind === 'string' ? o.kind : '',
    observed_at_ms: typeof o.observed_at_ms === 'number' ? o.observed_at_ms : 0,
    facts: (o.facts ?? {}) as Record<string, unknown>,
  };
}

/** Connection ids from a `list_connections` result. */
export function connectionIdsOf(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as { connections?: { connection_id?: unknown }[] };
    return (parsed.connections ?? [])
      .map((c) => c.connection_id)
      .filter((id): id is string => typeof id === 'string');
  } catch {
    return [];
  }
}

/** The four producer observations of one connection, latest of each kind. */
export interface ConnectionObservations {
  readonly connection_id: string;
  process?: ObservationView;
  handshake?: ObservationView;
  catalog?: ObservationView;
  access?: ObservationView;
}

const SLOT: Readonly<Record<string, keyof Omit<ConnectionObservations, 'connection_id'>>> = {
  process: 'process',
  handshake: 'handshake',
  catalog: 'catalog',
  access: 'access',
};

export function groupByConnection(
  views: readonly ObservationView[],
): Map<string, ConnectionObservations> {
  const out = new Map<string, ConnectionObservations>();
  for (const v of views) {
    const slot = SLOT[v.kind];
    if (!slot) continue;
    const entry = out.get(v.connection_id) ?? { connection_id: v.connection_id };
    entry[slot] = v;
    out.set(v.connection_id, entry);
  }
  return out;
}

export const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
export const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
export const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
