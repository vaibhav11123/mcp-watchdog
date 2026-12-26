import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BASELINE_OUTCOME,
  DEFAULT_REPAIR_LIMIT,
  OUTCOME_KINDS,
  readOutcomeRecord,
  selectField,
} from '../../../../packages/reliability-bench/src/swarm/outcomes';
import { REPO_ROOT } from './fixture';

interface FrozenKind {
  id: string;
  terminal: boolean;
  repairLimit?: number;
}

const protocol = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, 'reports/effective-access/protocol.json'), 'utf8'),
) as { outcomeKinds: FrozenKind[] };

describe('outcome kinds', () => {
  it('are exactly the five kinds frozen in protocol.json', () => {
    expect([...OUTCOME_KINDS].sort()).toEqual(protocol.outcomeKinds.map((kind) => kind.id).sort());
    expect(OUTCOME_KINDS).not.toContain(BASELINE_OUTCOME);
  });

  it('leave only harness_failed non-terminal, with the frozen repair limit', () => {
    const nonTerminal = protocol.outcomeKinds.filter((kind) => !kind.terminal);
    expect(nonTerminal.map((kind) => kind.id)).toEqual(['harness_failed']);
    expect(nonTerminal[0]!.repairLimit).toBe(DEFAULT_REPAIR_LIMIT);
  });
});

describe('outcome records', () => {
  it('accept every kind with what it needs', () => {
    expect(readOutcomeRecord('completed').kind).toBe('completed');
    expect(readOutcomeRecord({ kind: 'experiment_failed' }).kind).toBe('experiment_failed');
    expect(readOutcomeRecord({ kind: 'hypothesis_refuted' }).kind).toBe('hypothesis_refuted');
    expect(readOutcomeRecord({ kind: 'inconclusive', reason: 'HTTP 429' })).toEqual({
      kind: 'inconclusive',
      reason: 'HTTP 429',
    });
    expect(readOutcomeRecord({ kind: 'unsupported', evidence: ['no roots declared'] }).kind).toBe(
      'unsupported',
    );
    expect(readOutcomeRecord({ kind: 'harness_failed', repairs: 1 })).toEqual({
      kind: 'harness_failed',
      repairs: 1,
    });
  });

  it.each([
    [undefined, 'no outcome recorded'],
    [{ kind: 'passed' }, 'not a recognised kind'],
    [{ kind: 'inconclusive' }, 'inconclusive outcome has no reason'],
    [{ kind: 'inconclusive', reason: '  ' }, 'inconclusive outcome has no reason'],
    [{ kind: 'unsupported' }, 'unsupported outcome has no qualification evidence'],
    [{ kind: 'unsupported', evidence: [] }, 'unsupported outcome has no qualification evidence'],
    [{ kind: 'harness_failed' }, 'harness_failed outcome has no repair count'],
    [{ kind: 'harness_failed', repairs: -1 }, 'harness_failed outcome has no repair count'],
  ])('fail closed on %j', (value, error) => {
    const record = readOutcomeRecord(value);
    expect(record.kind).toBeUndefined();
    expect(record.error).toContain(error);
  });
});

describe('field selectors', () => {
  const doc = {
    hosts: {
      codex: {
        properties: [
          { property: 'native_child_creation', result: 'qualified' },
          { property: 'independent_child_mcp_config', result: 'unsupported' },
        ],
      },
    },
  };

  it('pick list items by key', () => {
    expect(
      selectField(doc, 'hosts.codex.properties[property=independent_child_mcp_config].result'),
    ).toBe('unsupported');
  });

  it('return undefined for a missing key, item or non-list', () => {
    expect(selectField(doc, 'hosts.claude.properties')).toBeUndefined();
    expect(selectField(doc, 'hosts.codex.properties[property=nope].result')).toBeUndefined();
    expect(selectField(doc, 'hosts.codex[property=x]')).toBeUndefined();
    expect(selectField(doc, undefined)).toBe(doc);
  });
});
