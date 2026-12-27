/**
 * Active diagnostic probe, kept separate from the passive recorder: calls
 * `list_allowed_directories` at defined points (start, before and after each
 * boundary event, end) and tags every call so the classifier can exclude probe
 * traffic from task observations.
 *
 * Tagging, in order of strength:
 *  1. `params._meta["mcp-watchdog/probe"] = { point, seq, boundary_event? }`
 *     (SDK clients via `runProbe`, raw-frame harnesses via `probeJsonRpcRequest`);
 *  2. a string id `mcp-watchdog-probe:<seq>:<point>` (raw-frame harnesses);
 *  3. for scripted-model hosts, where the host owns ids and `_meta`, an
 *     ordered list of probe markers matched to the host's untagged
 *     `list_allowed_directories` calls in order (`partitionProbeFrames`).
 */

import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { FrameRecord, ProbeTag, WireTapRecord } from './format';
import { PROBE_ID_PREFIX, PROBE_META_KEY, PROBE_TOOL, parseAllowedDirectories } from './probeTag';

export {
  PROBE_ID_PREFIX,
  PROBE_META_KEY,
  PROBE_POINTS,
  PROBE_TOOL,
  parseAllowedDirectories,
  readProbeTag,
} from './probeTag';

/** start, then before/after for each boundary event in order, then end; seq from 0. */
export function planProbeSchedule(boundaryEvents: readonly string[]): ProbeTag[] {
  const tags: ProbeTag[] = [{ point: 'start', seq: 0 }];
  for (const boundary_event of boundaryEvents) {
    tags.push({ point: 'before_boundary_event', seq: tags.length, boundary_event });
    tags.push({ point: 'after_boundary_event', seq: tags.length, boundary_event });
  }
  tags.push({ point: 'end', seq: tags.length });
  return tags;
}

export function probeCallParams(tag: ProbeTag): {
  name: string;
  arguments: Record<string, never>;
  _meta: Record<string, ProbeTag>;
} {
  return { name: PROBE_TOOL, arguments: {}, _meta: { [PROBE_META_KEY]: { ...tag } } };
}

export function probeRequestId(tag: ProbeTag): string {
  return `${PROBE_ID_PREFIX}${tag.seq}:${tag.point}`;
}

/** A complete JSON-RPC `tools/call` frame for harnesses that write raw stdio. */
export function probeJsonRpcRequest(tag: ProbeTag): {
  jsonrpc: '2.0';
  id: string;
  method: 'tools/call';
  params: ReturnType<typeof probeCallParams>;
} {
  return {
    jsonrpc: '2.0',
    id: probeRequestId(tag),
    method: 'tools/call',
    params: probeCallParams(tag),
  };
}

/** The function call a scripted model emits at a probe point; the host assigns id and `_meta`. */
export function scriptedProbeCall(): { name: string; arguments: Record<string, never> } {
  return { name: PROBE_TOOL, arguments: {} };
}

export interface ProbeObservation {
  tag: ProbeTag;
  /** null when the result did not have the `Allowed directories:` shape. */
  directories: string[] | null;
  isError: boolean;
  /** Monotonic duration of the call. */
  durationMs: number;
}

/** Run one tagged probe through an SDK client connected to the server (or to the wire-tap proxy). */
export async function runProbe(
  client: Pick<Client, 'request'>,
  tag: ProbeTag,
  options: { timeoutMs?: number } = {},
): Promise<ProbeObservation> {
  const start = process.hrtime.bigint();
  const result = await client.request(
    { method: 'tools/call', params: probeCallParams(tag) },
    CallToolResultSchema,
    options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : undefined,
  );
  return {
    tag,
    directories: parseAllowedDirectories(result),
    isError: result.isError === true,
    durationMs: Number(process.hrtime.bigint() - start) / 1e6,
  };
}

/** Run every tag in order, calling `beforeEach` to let the caller apply boundary events. */
export async function runProbeSchedule(
  client: Pick<Client, 'request'>,
  tags: readonly ProbeTag[],
  beforeEach?: (tag: ProbeTag) => Promise<void> | void,
): Promise<ProbeObservation[]> {
  const out: ProbeObservation[] = [];
  for (const tag of tags) {
    if (beforeEach) await beforeEach(tag);
    out.push(await runProbe(client, tag));
  }
  return out;
}

export interface ProbePartition {
  /** Probe request/response frames, with the tag that identified them. */
  probe: Array<{ record: FrameRecord; tag: ProbeTag; via: 'tag' | 'scripted_marker' }>;
  /** Frames that are task observations. */
  task: FrameRecord[];
  /**
   * Untagged probe-tool calls (and their responses) left over when no
   * scripted marker remains. The classifier must not count these as task
   * observations without a decision.
   */
  ambiguous: FrameRecord[];
}

function idKey(dir: string, id: unknown): string {
  return `${dir}|${typeof id}|${String(id)}`;
}

/**
 * Split wire-tap frames into probe and task traffic. `scriptedMarkers` is the
 * ordered list of probe points a scripted model executed; it is matched to
 * untagged `list_allowed_directories` calls in order.
 */
export function partitionProbeFrames(
  records: readonly WireTapRecord[],
  scriptedMarkers: readonly ProbeTag[] = [],
): ProbePartition {
  const out: ProbePartition = { probe: [], task: [], ambiguous: [] };
  const assigned = new Map<string, { tag: ProbeTag; via: 'tag' | 'scripted_marker' } | null>();
  let markerIdx = 0;
  for (const record of records) {
    if (record.kind !== 'frame') continue;
    if (record.rpc === 'request' && record.method === 'tools/call') {
      const key = idKey(record.dir, record.id);
      if (record.probe) {
        assigned.set(key, { tag: record.probe, via: 'tag' });
        out.probe.push({ record, tag: record.probe, via: 'tag' });
        continue;
      }
      if (record.event?.type === 'tool_call' && record.event.name === PROBE_TOOL) {
        const marker = scriptedMarkers[markerIdx];
        if (marker) {
          markerIdx++;
          assigned.set(key, { tag: marker, via: 'scripted_marker' });
          out.probe.push({ record, tag: marker, via: 'scripted_marker' });
        } else {
          assigned.set(key, null);
          out.ambiguous.push(record);
        }
        continue;
      }
    }
    if ((record.rpc === 'response' || record.rpc === 'error') && record.method === 'tools/call') {
      const key = idKey(record.dir === 'c2s' ? 's2c' : 'c2s', record.id);
      if (assigned.has(key)) {
        const hit = assigned.get(key) ?? null;
        assigned.delete(key);
        if (hit) out.probe.push({ record, tag: hit.tag, via: hit.via });
        else out.ambiguous.push(record);
        continue;
      }
    }
    out.task.push(record);
  }
  return out;
}
