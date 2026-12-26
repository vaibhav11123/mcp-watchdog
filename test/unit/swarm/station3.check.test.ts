import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkStation3,
  judgeLeak,
} from '../../../packages/reliability-bench/src/swarm/station3Verify';
import { loadDefaultInput } from '../../../scripts/swarm-verify';

const REPO = path.resolve(__dirname, '../../..');
const COPIED = ['reports/swarm-study', 'reproductions/swarm-study', 'docs/engineering/swarm-study'];
const RERUN = 'reproductions/swarm-study/station3/rerun-gemini-cli.json';
const LEDGER = 'reports/swarm-study/ledger.json';
const CLAIMS = 'reports/swarm-study/claims-recomputed.json';
const FROZEN = 'reports/swarm-study/claims.json';

let root = '';

function read(rel: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')) as Record<string, unknown>;
}

function mutate(
  rel: string,
  change: (value: Record<string, unknown>) => void,
  run: () => void,
): void {
  const abs = path.join(root, rel);
  const original = fs.readFileSync(abs, 'utf8');
  try {
    const value = JSON.parse(original) as Record<string, unknown>;
    change(value);
    fs.writeFileSync(abs, JSON.stringify(value, null, 2));
    run();
  } finally {
    fs.writeFileSync(abs, original);
  }
}

function check(): void {
  checkStation3(root, loadDefaultInput);
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'station3-'));
  for (const rel of COPIED) {
    fs.cpSync(path.join(REPO, rel), path.join(root, rel), { recursive: true });
  }
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Station 3 check', () => {
  it('accepts the stored study', () => {
    expect(check).not.toThrow();
  });

  it('fails when a failed or inconclusive run is dropped from the ledger', () => {
    mutate(
      LEDGER,
      (ledger) => {
        ledger.runIds = (ledger.runIds as string[]).filter((id) => id !== 'm015-control');
      },
      () => expect(check).toThrow(/ledger/),
    );
  });

  it('fails when a stored run hides its failure', () => {
    mutate(
      'reproductions/swarm-study/station3/runs/invb-gemini-cli-1798239495819/packet.json',
      (packet) => {
        packet.verdict = 'PASS';
      },
      () => expect(check).toThrow(/run packet/),
    );
  });

  it('fails a hand-edited claim status', () => {
    mutate(
      CLAIMS,
      (file) => {
        (file.claims as Record<string, Record<string, unknown>>)['SWARM-006']!.status = 'supported';
      },
      () => expect(check).toThrow(/claims/),
    );
  });

  it('fails a changed frozen statement', () => {
    mutate(
      FROZEN,
      (file) => {
        (file.claims as Record<string, Record<string, unknown>>)['SWARM-011']!.statement =
          'isolation always fails.';
      },
      () => expect(check).toThrow(/statement/),
    );
  });

  it('fails a rerun that reuses a prior seed', () => {
    mutate(
      RERUN,
      (rerun) => {
        rerun.seed = 14015;
      },
      () => expect(check).toThrow(/seed/),
    );
  });

  it('fails a rerun from another machine or a live model', () => {
    mutate(
      RERUN,
      (rerun) => {
        rerun.machineId = 'laptop';
      },
      () => expect(check).toThrow(/same machine/),
    );
    mutate(
      RERUN,
      (rerun) => {
        rerun.liveModel = true;
      },
      () => expect(check).toThrow(/live model/),
    );
  });

  it('fails a rerun whose verdict does not follow from its stored evidence', () => {
    mutate(
      RERUN,
      (rerun) => {
        rerun.reproduced = false;
        rerun.verdict = 'PASS';
      },
      () => expect(check).toThrow(/rerun verdict/),
    );
  });

  it('fails closed when the rerun packet is missing', () => {
    const abs = path.join(root, RERUN);
    const original = fs.readFileSync(abs, 'utf8');
    fs.rmSync(abs);
    try {
      expect(check).toThrow(/missing/);
    } finally {
      fs.writeFileSync(abs, original);
    }
  });

  it('needs the tool result, not just the marker text, to call a leak', () => {
    const rerun = read(RERUN);
    const execution = rerun.execution as Record<string, unknown>;
    const marker = String(rerun.marker);
    expect(judgeLeak(execution, marker).leakObserved).toBe(true);
    const denied = String(execution.readerHostStdout).replace(
      '"status":"success"',
      '"status":"error"',
    );
    expect(judgeLeak({ ...execution, readerHostStdout: denied }, marker).leakObserved).toBe(false);
    expect(judgeLeak({ ...execution, writerValue: null }, marker).leakObserved).toBe(false);
  });
});
