import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  evaluateGate,
  loadGateSpec,
  type GateSpec,
} from '../../../packages/reliability-bench/src/swarm/gate';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function write(root: string, rel: string, text: string): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
}

function fixture(publishSet: unknown, files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'public-scan-gate-'));
  temps.push(root);
  const spec: GateSpec = {
    version: 1,
    requiredIds: ['PUB'],
    excludeFromAll: [],
    forbiddenScoreboardStatuses: [],
    scoreboardPath: 'scoreboard.json',
    gateDir: 'gates',
    gates: {
      PUB: {
        predecessors: [],
        predicates: [
          {
            name: 'publish_set_has_no_machine_identifiers',
            kind: 'publicOutputScan',
            publishSet: { from: 'publish-decision.json', field: 'publishSet' },
          },
        ],
      },
    },
  };
  write(root, 'gates.json', JSON.stringify(spec));
  write(root, 'publish-decision.json', JSON.stringify({ publishSet }));
  for (const [rel, text] of Object.entries(files)) {
    write(root, rel, text);
  }
  return root;
}

async function evaluate(root: string) {
  return evaluateGate('PUB', { repoRoot: root, specPath: 'gates.json' });
}

describe('publicOutputScan gate predicate', () => {
  it('passes a clean publish set', async () => {
    const root = fixture([{ path: 'docs/RESULTS.md' }, 'site'], {
      'docs/RESULTS.md': '# Results\nRan in [workspace] as pid-1.\n',
      'site/index.html': `<p>digest sha256:${'ab'.repeat(32)}</p>\n`,
    });
    const result = await evaluate(root);
    expect(result.exitCode).toBe(0);
  });

  it('fails with file, kinds and line but never the matched text', async () => {
    const leakedPath = '/home/someone/.gemini/settings.json';
    const root = fixture([{ path: 'docs/RESULTS.md' }], {
      'docs/RESULTS.md': `ok\nread ${leakedPath}\nsession 0f1e2d3c-4b5a-4969-8877-665544332211\n`,
    });
    const result = await evaluate(root);
    expect(result.exitCode).toBe(1);
    const reason = result.failingReasons.join('\n');
    expect(reason).toContain('docs/RESULTS.md: 1 home-path, 1 uuid (first at line 2)');
    expect(reason).not.toContain(leakedPath);
    expect(reason).not.toContain('0f1e2d3c');
  });

  it('fails closed on a missing file, an empty set or a malformed entry', async () => {
    expect((await evaluate(fixture([{ path: 'gone.md' }], {}))).failingReasons.join()).toContain(
      'missing artifact: gone.md',
    );
    expect((await evaluate(fixture([], {}))).failingReasons.join()).toContain(
      'publish set is empty',
    );
    expect((await evaluate(fixture([{ sha256: 'x' }], {}))).failingReasons.join()).toContain(
      'publish set entry has no path',
    );
    expect((await evaluate(fixture('not-a-list', {}))).exitCode).toBe(1);
  });

  it('is part of the M020 publish gate for the swarm-study publish set', () => {
    const spec = loadGateSpec(REPO_ROOT);
    expect(spec.gates.M020!.predicates).toContainEqual({
      name: 'publish_set_has_no_machine_identifiers',
      kind: 'publicOutputScan',
      publishSet: {
        from: 'reports/swarm-study/factory/publish-decision.json',
        field: 'publishSet',
      },
    });
  });
});
