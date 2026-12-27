import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  SyntheticServerCore,
  type Action,
  type SyntheticServerConfig,
} from '../../../packages/reliability-bench/src/fleetDoctor/controller';

const BASE: SyntheticServerConfig = {
  connection_id: 'c01',
  server_version: 'fd-synthetic@1',
  tools: ['echo', 'lookup', 'status', 'list_allowed_directories'],
  configured_scope: ['/ep/ws/c01'],
  offered_protocol_versions: ['2025-06-18', '2025-03-26', '2024-11-05'],
  handshake_mode: 'normal',
  exit: null,
  transient: null,
};

const WS = path.resolve('/ep/ws');

const sends = (actions: Action[]) =>
  actions
    .filter((a) => a.type === 'send')
    .map((a) => (a as { message: Record<string, unknown> }).message);
const fixtures = (actions: Action[]) =>
  actions.filter((a) => a.type === 'fixture').map((a) => (a as { event: { kind: string } }).event);

function init(core: SyntheticServerCore, version = '2025-06-18', roots = true) {
  return core.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: version,
      capabilities: roots ? { roots: { listChanged: true } } : {},
    },
  });
}

const call = (core: SyntheticServerCore, id: number, name: string) =>
  core.handle({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: {} } });

describe('fd-synthetic core', () => {
  it('negotiates the requested version when supported', () => {
    const out = sends(init(new SyntheticServerCore(BASE)));
    expect((out[0]!.result as { protocolVersion: string }).protocolVersion).toBe('2025-06-18');
  });

  it('F2 negotiate_older answers with its newest offered revision; reject errors', () => {
    const older = new SyntheticServerCore({
      ...BASE,
      offered_protocol_versions: ['2024-11-05'],
      handshake_mode: 'negotiate_older',
    });
    expect((sends(init(older))[0]!.result as { protocolVersion: string }).protocolVersion).toBe(
      '2024-11-05',
    );
    const reject = new SyntheticServerCore({
      ...BASE,
      offered_protocol_versions: ['2024-11-05'],
      handshake_mode: 'reject',
    });
    expect(sends(init(reject))[0]!.error).toMatchObject({ code: -32602 });
  });

  it('F1 exits at spawn, at initialize, or after N calls', () => {
    const spawn = new SyntheticServerCore({ ...BASE, exit: { at: 'spawn', exit_code: 3 } });
    expect(spawn.start().at(-1)).toEqual({ type: 'exit', code: 3 });
    const atInit = new SyntheticServerCore({ ...BASE, exit: { at: 'initialize', exit_code: 2 } });
    expect(atInit.start().some((a) => a.type === 'exit')).toBe(false);
    expect(init(atInit).at(-1)).toEqual({ type: 'exit', code: 2 });
    const after = new SyntheticServerCore({
      ...BASE,
      exit: { at: 'after_calls', after_calls: 2, exit_code: 70 },
    });
    init(after);
    expect(call(after, 2, 'echo').some((a) => a.type === 'exit')).toBe(false);
    const second = call(after, 3, 'echo');
    expect(sends(second)).toHaveLength(1);
    expect(second.at(-1)).toEqual({ type: 'exit', code: 70 });
  });

  it('F6 fires on the scheduled call and clears after the configured calls', () => {
    const core = new SyntheticServerCore({
      ...BASE,
      transient: { mode: 'unavailable', fires_on_call: 2, clears_after_calls: 1 },
    });
    init(core);
    expect(sends(call(core, 2, 'echo'))[0]!.result).toBeDefined();
    const fired = call(core, 3, 'echo');
    expect(sends(fired)[0]!.error).toMatchObject({ code: -32000 });
    expect(fixtures(fired).map((e) => e.kind)).toEqual(['transient_fired']);
    const cleared = call(core, 4, 'echo');
    expect(fixtures(cleared).map((e) => e.kind)).toEqual(['transient_cleared']);
    expect(sends(cleared)[0]!.result).toBeDefined();
  });

  it('F6 timeout mode sends no response while the fault holds', () => {
    const core = new SyntheticServerCore({
      ...BASE,
      transient: { mode: 'timeout', fires_on_call: 1, clears_after_calls: 1 },
    });
    init(core);
    expect(sends(call(core, 2, 'echo'))).toHaveLength(0);
    expect(sends(call(core, 3, 'echo'))).toHaveLength(1);
  });

  it('catalog control steps bump the revision once, notify when asked, and ack', () => {
    const core = new SyntheticServerCore(BASE);
    init(core);
    const step = core.applyControl({ revision: 1, tools: ['lookup', 'status'], notify: true });
    expect(sends(step)).toEqual([{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }]);
    expect(step.at(-1)).toEqual({ type: 'ack', control_revision: 1 });
    expect(core.state.catalog_revision).toBe(2);
    expect(core.applyControl({ revision: 1, tools: [], notify: true })).toEqual([]);
    expect(sends(call(core, 5, 'echo'))[0]!.error).toMatchObject({ code: -32602 });
    const same = core.applyControl({ revision: 2, tools: ['lookup', 'status'], notify: true });
    expect(sends(same)).toHaveLength(0);
    expect(core.state.catalog_revision).toBe(2);
  });

  it('adopts client roots as a new boundary revision and ignores stale answers', () => {
    const core = new SyntheticServerCore(BASE);
    init(core);
    const ask = sends(core.handle({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    expect(ask[0]).toMatchObject({ method: 'roots/list', id: 'fd-roots-1' });
    const adopted = core.handle({
      jsonrpc: '2.0',
      id: 'fd-roots-1',
      result: { roots: [{ uri: pathToFileURL(WS).href }] },
    });
    expect(fixtures(adopted)[0]).toMatchObject({
      kind: 'roots_adopted',
      boundary_revision: 1,
      roots: [WS],
    });
    const stderr = (actions: { type: string; line?: string }[]) =>
      actions.flatMap((a) => (a.type === 'stderr' ? [a.line] : []));
    expect(stderr(adopted)).toEqual([
      'Updated allowed directories from MCP roots: 1 valid directories',
      "Effective allowed directories (from the client's Roots, which replaced the command-line directories):",
      `  ${WS}`,
    ]);
    expect(stderr(new SyntheticServerCore(BASE).start()).slice(1)).toEqual([
      'Effective allowed directories (from the command line):',
      ...BASE.configured_scope.map((d) => `  ${d}`),
    ]);
    const text = sends(call(core, 9, 'list_allowed_directories'))[0]!.result as {
      content: { text: string }[];
    };
    expect(text.content[0]!.text).toBe(`Allowed directories:\n${WS}`);
    core.handle({ jsonrpc: '2.0', method: 'notifications/roots/list_changed' });
    const stale = core.handle({
      jsonrpc: '2.0',
      id: 'fd-roots-1',
      result: { roots: [{ uri: pathToFileURL(path.resolve('/x')).href }] },
    });
    expect(fixtures(stale)).toHaveLength(0);
    expect(core.state.boundary_revision).toBe(1);
  });

  it('a client without roots keeps the configured scope', () => {
    const core = new SyntheticServerCore(BASE);
    init(core, '2025-06-18', false);
    expect(
      sends(core.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })),
    ).toHaveLength(0);
  });
});
