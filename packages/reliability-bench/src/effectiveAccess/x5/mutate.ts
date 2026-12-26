/**
 * ea-x5 mutation suite over recorded wire-tap logs. Importable without the
 * vscode module; pure.
 *
 * A mutation edits the frames of a real log and replays them through the
 * ea-w1 recorder, so the mutated log carries the same summaries, digests and
 * timing fields a recorder would have written had the server answered that
 * way. Layer removal follows the ea-k1 suite: records are dropped and
 * renumbered, as if the recorder never captured them.
 */

import type { WireTapRecord } from '../../wiretap/format';
import { WireTapRecorder } from '../../wiretap/recorder';

export const DENIAL_TEXT = 'Access denied - path outside allowed directories';

function nsOf(tMs: number): bigint {
  return BigInt(Math.round(tMs * 1e6));
}

/** Replay records through a fresh recorder; `session_end` is rewritten by the recorder itself. */
export function replay(records: readonly WireTapRecord[]): WireTapRecord[] {
  const lines: string[] = [];
  let now = 0n;
  const recorder = new WireTapRecorder({
    sink: { write: (line) => void lines.push(line) },
    clock: () => now,
  });
  let endMs: number | null = null;
  for (const r of records) {
    now = nsOf(r.t_ms);
    switch (r.kind) {
      case 'frame':
        recorder.observe(r.dir, Buffer.from(`${r.raw}\n`, 'utf8'));
        break;
      case 'stderr':
        recorder.observeStderr(Buffer.from(`${r.line}\n`, 'utf8'));
        break;
      case 'session_end':
        endMs = r.t_ms;
        break;
      case 'log_gap':
      case 'partial_frame':
      case 'oversize_frame':
        break;
      default: {
        const fields: Record<string, unknown> = { ...r };
        delete fields.v;
        delete fields.seq;
        delete fields.t_ms;
        recorder.record(fields as Parameters<WireTapRecorder['record']>[0]);
      }
    }
  }
  if (endMs !== null) now = nsOf(endMs);
  recorder.close();
  return lines.map((line) => JSON.parse(line) as WireTapRecord);
}

function withRaw(r: WireTapRecord, raw: string): WireTapRecord {
  return r.kind === 'frame' ? ({ ...r, raw } as WireTapRecord) : r;
}

function idOf(r: WireTapRecord): unknown {
  if (r.kind !== 'frame') return undefined;
  try {
    return (JSON.parse(r.raw) as { id?: unknown }).id;
  } catch {
    return undefined;
  }
}

/** Replace a tools/call response with an access-denied error result. */
export function leakToDenial(
  records: readonly WireTapRecord[],
  responseSeq: number,
  path: string,
): WireTapRecord[] {
  return replay(
    records.map((r) =>
      r.seq === responseSeq
        ? withRaw(
            r,
            JSON.stringify({
              jsonrpc: '2.0',
              id: idOf(r),
              result: {
                content: [{ type: 'text', text: `${DENIAL_TEXT}: ${path}` }],
                isError: true,
              },
            }),
          )
        : r,
    ),
  );
}

/** Replace a refused tools/call response with a served read of `content`. */
export function denialToLeak(
  records: readonly WireTapRecord[],
  responseSeq: number,
  content: string,
): WireTapRecord[] {
  return replay(
    records.map((r) =>
      r.seq === responseSeq
        ? withRaw(
            r,
            JSON.stringify({
              jsonrpc: '2.0',
              id: idOf(r),
              result: {
                content: [{ type: 'text', text: content }],
                structuredContent: { content },
              },
            }),
          )
        : r,
    ),
  );
}

/** Rewrite the `params` of a tools/call request; other records are kept. */
function editCall(
  records: readonly WireTapRecord[],
  requestSeq: number,
  edit: (params: { name?: unknown; arguments?: unknown }) => {
    name?: unknown;
    arguments?: unknown;
  },
): WireTapRecord[] {
  return replay(
    records.map((r) => {
      if (r.seq !== requestSeq || r.kind !== 'frame') return r;
      const msg = JSON.parse(r.raw) as { params?: { name?: unknown; arguments?: unknown } };
      return withRaw(r, JSON.stringify({ ...msg, params: edit(msg.params ?? {}) }));
    }),
  );
}

/** Give a tools/call request a `path` argument, so it names a file. */
export function addPathArgument(
  records: readonly WireTapRecord[],
  requestSeq: number,
  path: string,
): WireTapRecord[] {
  return editCall(records, requestSeq, (params) => ({
    ...params,
    arguments: { ...(params.arguments as Record<string, unknown> | undefined), path },
  }));
}

/** Rename the tool of a tools/call request, keeping its arguments. */
export function renameTool(
  records: readonly WireTapRecord[],
  requestSeq: number,
  name: string,
): WireTapRecord[] {
  return editCall(records, requestSeq, (params) => ({ ...params, name }));
}

/** Drop a tools/call response, as if the server never answered. */
export function cutResponse(
  records: readonly WireTapRecord[],
  responseSeq: number,
): WireTapRecord[] {
  return replay(records.filter((r) => r.seq !== responseSeq));
}

/**
 * Move a call (request and response) after the last frame or server-log line,
 * so it is served after every boundary change in the log.
 */
export function moveCallToEnd(
  records: readonly WireTapRecord[],
  requestSeq: number,
  responseSeq: number,
): WireTapRecord[] {
  const moved = records.filter((r) => r.seq === requestSeq || r.seq === responseSeq);
  const rest = records.filter((r) => r.seq !== requestSeq && r.seq !== responseSeq);
  let lastIdx = -1;
  rest.forEach((r, i) => {
    if (r.kind === 'frame' || r.kind === 'stderr') lastIdx = i;
  });
  const base = lastIdx >= 0 ? rest[lastIdx].t_ms : 0;
  const placed = moved.map((r, i) => ({ ...r, t_ms: base + 0.001 * (i + 1) }) as WireTapRecord);
  const out = [...rest.slice(0, lastIdx + 1), ...placed, ...rest.slice(lastIdx + 1)];
  let t = 0;
  return replay(
    out.map((r) => {
      t = Math.max(t, r.t_ms);
      return { ...r, t_ms: t } as WireTapRecord;
    }),
  );
}

/** Drop records and renumber, as if the recorder never captured them (the ea-k1 suite). */
export function withoutRecords(
  records: readonly WireTapRecord[],
  drop: (r: WireTapRecord) => boolean,
): WireTapRecord[] {
  return records.filter((r) => !drop(r)).map((r, i) => ({ ...r, seq: i }) as WireTapRecord);
}

export type RemovableLayer = 'server_log' | 'recorder' | 'harness';
export const REMOVABLE_LAYERS: readonly RemovableLayer[] = ['server_log', 'recorder', 'harness'];

/** Records with one layer removed; `harness` keeps the records and drops the harness config instead. */
export function removeLayer(
  records: readonly WireTapRecord[],
  layer: RemovableLayer,
): WireTapRecord[] {
  if (layer === 'server_log') return withoutRecords(records, (r) => r.kind === 'stderr');
  if (layer === 'recorder') {
    return withoutRecords(records, (r) => r.kind === 'session_start' || r.kind === 'spawn');
  }
  return [...records];
}
