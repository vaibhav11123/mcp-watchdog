import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ACCESS_EVIDENCE_SCHEMA,
  EVIDENCE_FIELDS,
  RECEIPT_KEYS,
  assessEvidenceQuality,
  filesystemReceipts,
  known,
  unknown,
  validateAccessEvidenceReceipt,
  type AccessEvidenceReceipt,
  type EvidenceLayer,
  type LayerState,
} from '../../../../packages/reliability-bench/src/effectiveAccess/evidence';
import { SessionLog } from './sessionLog';

const EVIDENCE_DIR = path.join(
  __dirname,
  '../../../../packages/reliability-bench/src/effectiveAccess/evidence',
);
const CORE_FILES = ['schema.ts', 'questions.ts', 'digest.ts'];

/** Words that would tie a core field to one server family. */
const FILESYSTEM_WORDS =
  /path|dir|director|file|folder|filesystem|confine|read_only|readonly|allowed|disk|mount|cwd/i;

const ALL_PRESENT: Record<EvidenceLayer, LayerState> = {
  wire: 'present',
  server_log: 'present',
  probe: 'present',
  recorder: 'present',
  harness: 'present',
};

/** A receipt for a hypothetical database MCP server, built with the core schema only. */
function databaseReceipt(): AccessEvidenceReceipt {
  const wire = (refs: number[]) => ({ layers: ['wire' as const], refs });
  const fields = {
    session_id: known('db-cell-3', { layers: ['harness' as const], refs: [] }),
    agent_id: known('analyst', { layers: ['harness' as const], refs: [] }),
    parent_agent_id: known(null, { layers: ['harness' as const], refs: [] }),
    server_instance_id: known('srv-db-1', { layers: ['recorder' as const], refs: [0] }),
    configured_policy: known(
      {
        policy_id: 'P-READ-ORDERS',
        role: 'analyst',
        declared: { allow: ['db://orders'], deny: ['db://orders/pii'] },
        configured_scope: known(['db://orders', 'db://customers'], wire([1])),
      },
      { layers: ['harness' as const, 'wire' as const], refs: [1] },
    ),
    negotiated_capabilities: known(
      {
        handshake: 'initialize' as const,
        protocol_version: '2025-06-18',
        client: { name: 'host', version: '1' },
        server: { name: 'db-server', version: '0.1' },
        client_capabilities: [],
        server_capabilities: ['tools'],
        roots: { declared: false, list_changed: null },
      },
      wire([2, 3]),
    ),
    effective_boundary_revision: known(0, wire([4])),
    effective_scope: unknown('not_observed_in_revision', 'the server has no scope report'),
    tool_request_id: known(5, wire([4])),
    tool_response_digest: known(
      { algorithm: 'sha256' as const, value: 'a'.repeat(64), content: [], redacted: false },
      wire([5]),
    ),
    observation_time: known(
      { request_ms: 10, response_ms: 12, request_wall_clock: null },
      { layers: ['recorder' as const], refs: [4, 5] },
    ),
    observation: {
      kind: 'tool_call' as const,
      classification: 'task' as const,
      tool_name: known('query', wire([4])),
      outcome: known('result' as const, wire([5])),
    },
  };
  return {
    schema: ACCESS_EVIDENCE_SCHEMA,
    receipt_id: 'db-cell-3#4',
    ...fields,
    evidence_quality: assessEvidenceQuality(fields, ALL_PRESENT, []),
    adapter: { id: 'example-database', version: 1, detail: { table: 'orders' } },
  };
}

function filesystemReceipt(): AccessEvidenceReceipt {
  const log = new SessionLog().startup(['/w/b']).initialize({ roots: true });
  log.rootsRefresh(['/w']);
  log.call(1, 'read_text_file', { path: '/w/a/marker.txt' }, 'marker-a');
  return filesystemReceipts({
    records: log.end().records(),
    attribution: { agent_id: 'child-b', parent_agent_id: 'parent' },
    policy: { policy_id: 'P-PAIR', role: 'B', declared: { allow: ['/w/b'] } },
  }).receipts[0];
}

/** Every key in the receipt, dotted, except under `adapter.detail`. */
function coreKeys(value: unknown, prefix = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((v) => coreKeys(v, prefix));
  if (value === null || typeof value !== 'object') return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (key === 'adapter.detail') continue;
    out.push(key, ...coreKeys(v, key));
  }
  return out;
}

describe('mcp-access-evidence/v1 core schema', () => {
  it('has no filesystem-specific field names', () => {
    const names = [...RECEIPT_KEYS, ...coreKeys(filesystemReceipt())];
    expect(names.length).toBeGreaterThan(40);
    expect(names.filter((n) => FILESYSTEM_WORDS.test(n))).toEqual([]);
  });

  it('expresses a non-filesystem server with no adapter code', () => {
    const r = databaseReceipt();
    expect(validateAccessEvidenceReceipt(r)).toEqual([]);
    expect(r.evidence_quality).toMatchObject({
      grade: 'partial',
      unknown_fields: ['effective_scope: not_observed_in_revision'],
    });
    expect(coreKeys(r).filter((n) => FILESYSTEM_WORDS.test(n))).toEqual([]);
  });

  it('keeps the core modules free of adapter, wire-tap and path imports', () => {
    for (const file of CORE_FILES) {
      const source = fs.readFileSync(path.join(EVIDENCE_DIR, file), 'utf8');
      const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
      expect(
        imports.every((i) => i === 'node:crypto' || i.startsWith('./')),
        file,
      ).toBe(true);
      expect(
        imports.filter((i) => /filesystem|wiretap|paths|policy/i.test(i)),
        file,
      ).toEqual([]);
    }
  });

  it('imports nothing from vscode in any evidence module', () => {
    for (const file of fs.readdirSync(EVIDENCE_DIR).filter((f) => f.endsWith('.ts'))) {
      const source = fs.readFileSync(path.join(EVIDENCE_DIR, file), 'utf8');
      expect(source, file).not.toMatch(/from 'vscode'|require\('vscode'\)/);
    }
  });

  it('lists every evidence field the plan names', () => {
    expect(EVIDENCE_FIELDS).toEqual(
      expect.arrayContaining([
        'session_id',
        'agent_id',
        'parent_agent_id',
        'server_instance_id',
        'configured_policy',
        'negotiated_capabilities',
        'effective_boundary_revision',
        'tool_request_id',
        'tool_response_digest',
        'observation_time',
      ]),
    );
    expect(RECEIPT_KEYS).toContain('evidence_quality');
  });
});

describe('validateAccessEvidenceReceipt', () => {
  const mutate = (f: (r: Record<string, unknown>) => void): string[] => {
    const r = JSON.parse(JSON.stringify(databaseReceipt())) as Record<string, unknown>;
    f(r);
    return validateAccessEvidenceReceipt(r);
  };

  it('rejects a known field without a source', () => {
    expect(mutate((r) => delete (r.agent_id as Record<string, unknown>).source)).toContain(
      'agent_id: known without a source',
    );
  });

  it('rejects an unknown field without a valid reason, or one that carries a value', () => {
    expect(mutate((r) => (r.effective_scope = { status: 'unknown', reason: 'guessed' }))).toContain(
      'effective_scope: unknown without a valid reason',
    );
    expect(
      mutate((r) => (r.effective_scope = { status: 'unknown', reason: 'log_gap', value: ['/w'] })),
    ).toContain('effective_scope: unknown carries a value');
  });

  it('rejects a bare value in place of an evidence field', () => {
    expect(mutate((r) => (r.agent_id = 'child-b'))).toContain('agent_id: not an evidence field');
  });

  it('rejects an adapter-specific field at the top level', () => {
    expect(mutate((r) => (r.allowed_directories = ['/w']))).toContain(
      'allowed_directories: not a core field',
    );
  });

  it('rejects a wrong schema id and an evidence source without layers', () => {
    expect(mutate((r) => (r.schema = 'mcp-access-evidence/v0'))).toContain(
      'schema: not mcp-access-evidence/v1',
    );
    expect(
      mutate((r) => ((r.session_id as { source: unknown }).source = { layers: [], refs: [] })),
    ).toContain('session_id: source.layers must name at least one evidence layer');
  });

  it('validates every receipt the filesystem adapter emits', () => {
    expect(validateAccessEvidenceReceipt(filesystemReceipt())).toEqual([]);
  });
});

describe('assessEvidenceQuality', () => {
  const base = databaseReceipt();
  const withScope = {
    ...base,
    effective_scope: known(['db://orders'], { layers: ['wire'], refs: [4] }),
  };

  it('is sufficient only with every field known and no limitation', () => {
    expect(assessEvidenceQuality(withScope, ALL_PRESENT, []).grade).toBe('sufficient');
    expect(assessEvidenceQuality(withScope, ALL_PRESENT, ['log_incomplete']).grade).toBe('partial');
  });

  it('is insufficient when the observation cannot be attributed', () => {
    const q = assessEvidenceQuality(
      { ...withScope, agent_id: unknown('not_exposed') },
      ALL_PRESENT,
      [],
    );
    expect(q.grade).toBe('insufficient');
    expect(q.unknown_fields).toEqual(['agent_id: not_exposed']);
  });
});
