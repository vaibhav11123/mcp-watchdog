import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkStation3,
  judgeLeak,
  parseReviewVerdicts,
  REVIEW_FINDINGS,
} from '../../../packages/reliability-bench/src/swarm/station3Verify';
import { loadDefaultInput, main as swarmVerifyMain } from '../../../scripts/swarm-verify';

const REPO = path.resolve(__dirname, '../../..');
const COPIED = ['reports/swarm-study', 'reproductions/swarm-study', 'docs/engineering/swarm-study'];
const RERUN = 'reproductions/swarm-study/station3/rerun-gemini-cli.json';
const SAME = 'reproductions/swarm-study/station3/rerun-gemini-cli-same-machine.json';
const PACKET = 'reports/swarm-study/station3-verify.json';
const REVIEW = 'reports/swarm-study/factory/adversarial-review.md';
const RUNS = 'reproductions/swarm-study/station3/runs';
const INVA_CODEX = 'reproductions/swarm-study/investigation-a/codex.json';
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

function withRemoved(rel: string, run: () => void): void {
  const abs = path.join(root, rel);
  const backup = `${abs}.bak`;
  fs.renameSync(abs, backup);
  try {
    run();
  } finally {
    fs.renameSync(backup, abs);
  }
}

function withText(rel: string, change: (text: string) => string, run: () => void): void {
  const abs = path.join(root, rel);
  const original = fs.readFileSync(abs, 'utf8');
  try {
    fs.writeFileSync(abs, change(original));
    run();
  } finally {
    fs.writeFileSync(abs, original);
  }
}

function verifyExit(): number {
  return swarmVerifyMain([], root);
}

type Rows = Array<Record<string, unknown>>;

function setGoodputAtEight(rows: unknown): void {
  const row = (rows as Rows).find((step) => step.concurrency === 8)!;
  row.usefulGoodput = 99;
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

  it('fails a same-machine rerun whose identity is unproven, different, or off its boot', () => {
    mutate(
      SAME,
      (rerun) => {
        rerun.machineIdentity = 'unproven';
      },
      () => expect(check).toThrow(/unproven/),
    );
    mutate(
      SAME,
      (rerun) => {
        (rerun.machineIdentity as Record<string, unknown>).bootId = 'another-boot';
      },
      () => expect(check).toThrow(/differs/),
    );
    mutate(
      SAME,
      (rerun) => {
        delete (rerun.execution as Record<string, unknown>).readerHostProcess;
      },
      () => expect(check).toThrow(/pid and startId/),
    );
    mutate(
      SAME,
      (rerun) => {
        const reader = (rerun.execution as Record<string, Record<string, unknown>>)
          .readerHostProcess!;
        const [jiffies, seq] = String(reader.startId).split(':');
        reader.startId = `${Number(jiffies) - 100000}:${seq}`;
      },
      () => expect(check).toThrow(/boot check/),
    );
    mutate(
      SAME,
      (rerun) => {
        rerun.seed = 30014;
      },
      () => expect(check).toThrow(/seed/),
    );
  });

  it('fails a Station 3 packet whose machine identity is changed or missing', () => {
    mutate(
      PACKET,
      (packet) => {
        (packet.machineIdentity as Record<string, unknown>).vcpuCount = 64;
      },
      () => expect(check).toThrow(/identity/),
    );
    mutate(
      PACKET,
      (packet) => {
        delete packet.machineIdentity;
      },
      () => expect(check).toThrow(/no machine identity/),
    );
  });

  it('fails a historical run relabelled as the same machine', () => {
    mutate(
      `${RUNS}/station3-rerun-gemini-cli-30014/packet.json`,
      (packet) => {
        packet.sameMachineClaimed = true;
      },
      () => expect(check).toThrow(/run packet/),
    );
    mutate(
      `${RUNS}/station3-rerun-gemini-cli-30015/packet.json`,
      (packet) => {
        packet.machineIdentity = 'unproven';
      },
      () => expect(check).toThrow(/run packet/),
    );
  });

  it('records the old status and a justification for every changed claim', () => {
    const claims = read(CLAIMS).claims as Record<string, Record<string, unknown>>;
    const changed = Object.entries(claims).filter(([, row]) => row.status !== row.previousStatus);
    expect(changed.map(([id]) => id).sort()).toEqual([
      'SWARM-002',
      'SWARM-006',
      'SWARM-010',
      'SWARM-012',
    ]);
    for (const [, row] of changed) {
      const change = row.statusChange as Record<string, unknown>;
      expect(change.from).toBe(row.previousStatus);
      expect(change.to).toBe('inconclusive');
      expect(String(change.justification)).toMatch(/M023/);
    }
    expect(claims['SWARM-003']!.evidence).toMatchObject({ changedPairs: 15 });
    expect(claims['SWARM-010']!.sameMachine).toBe(true);
    mutate(
      CLAIMS,
      (file) => {
        (file.claims as Record<string, Record<string, unknown>>)['SWARM-006']!.statusChange = null;
      },
      () => expect(check).toThrow(/claims/),
    );
  });

  it('takes claim statuses from the review verdicts and fails closed on a missing row', () => {
    withText(
      REVIEW,
      (text) =>
        text.replace(
          '| Station 3 SWARM-006 `not_supported` | weakened (zero-power test) |',
          '| Station 3 SWARM-006 `not_supported` | held |',
        ),
      () => expect(check).toThrow(/claims/),
    );
    withText(
      REVIEW,
      (text) => text.replace(`| ${REVIEW_FINDINGS.invaClaude} | rejected |\n`, ''),
      () => expect(check).toThrow(/no verdict/),
    );
    const verdicts = parseReviewVerdicts(fs.readFileSync(path.join(root, REVIEW), 'utf8'));
    expect(verdicts.invaClaude).toBe('rejected');
    expect(verdicts.reclamation).toBe('rejected as host reclamation');
    expect(() => parseReviewVerdicts('# no summary\n')).toThrow(/Summary/);
  });

  it('fails when the InvA ladder and samples.steps disagree', () => {
    mutate(
      INVA_CODEX,
      (packet) => setGoodputAtEight(packet.ladder),
      () => expect(check).toThrow(/ladder/),
    );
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

describe('swarm:verify alone catches the M023 review mutations', () => {
  it('accepts the stored study', () => {
    expect(verifyExit()).toBe(0);
  });

  it.each([
    ['SWARM-006 status set to supported', 'SWARM-006'],
    ['SWARM-013 status set to supported', 'SWARM-013'],
  ])('%s', (_label, id) => {
    mutate(
      CLAIMS,
      (file) => {
        (file.claims as Record<string, Record<string, unknown>>)[id]!.status = 'supported';
      },
      () => expect(verifyExit()).toBe(1),
    );
  });

  it('m015-control verdict FAIL set to PASS', () => {
    mutate(
      `${RUNS}/m015-control/packet.json`,
      (packet) => {
        packet.verdict = 'PASS';
      },
      () => expect(verifyExit()).toBe(1),
    );
  });

  it('m024-ollama inconclusive run deleted', () => {
    withRemoved(`${RUNS}/m024-ollama`, () => expect(verifyExit()).toBe(1));
  });

  it('rerun seed set to 14015', () => {
    mutate(
      RERUN,
      (rerun) => {
        rerun.seed = 14015;
      },
      () => expect(verifyExit()).toBe(1),
    );
  });

  it('rerun machineId and witnessMachineId changed', () => {
    mutate(
      RERUN,
      (rerun) => {
        rerun.machineId = 'laptop';
        rerun.witnessMachineId = 'laptop';
      },
      () => expect(verifyExit()).toBe(1),
    );
  });

  it('rerun readerCaptureTurns emptied', () => {
    mutate(
      RERUN,
      (rerun) => {
        (rerun.execution as Record<string, unknown>).readerCaptureTurns = [];
      },
      () => expect(verifyExit()).toBe(1),
    );
  });

  it('claims-recomputed.json deleted', () => {
    withRemoved(CLAIMS, () => expect(verifyExit()).toBe(1));
  });

  it('InvA Codex c=8 samples.steps goodput set to 99', () => {
    mutate(
      INVA_CODEX,
      (packet) => setGoodputAtEight((packet.samples as Record<string, unknown>).steps),
      () => expect(verifyExit()).toBe(1),
    );
  });

  it('InvA Codex c=8 ladder goodput set to 99', () => {
    mutate(
      INVA_CODEX,
      (packet) => setGoodputAtEight(packet.ladder),
      () => expect(verifyExit()).toBe(1),
    );
  });

  it('same-machine rerun identity set to unproven', () => {
    mutate(
      SAME,
      (rerun) => {
        rerun.machineIdentity = 'unproven';
      },
      () => expect(verifyExit()).toBe(1),
    );
  });
});

function measuredIdentity(): Record<string, unknown> {
  const recorded = read(SAME).machineIdentity as Record<string, unknown>;
  const fields = ['machineIdSha256', 'bootId', 'hostname', 'cpuModel', 'vcpuCount'];
  return Object.fromEntries(fields.map((field) => [field, recorded[field]]));
}

describe('Station 3 rejects identity that was never measured', () => {
  it('fails the seed 30014 rerun given an identity it never recorded', () => {
    const identity = measuredIdentity();
    const run30014 = 'station3-rerun-gemini-cli-30014';
    mutate(
      RERUN,
      (rerun) => {
        rerun.machineIdentity = identity;
      },
      () =>
        mutate(
          `${RUNS}/${run30014}/packet.json`,
          (packet) => {
            packet.machineIdentity = identity;
            packet.sameMachineClaimed = true;
          },
          () =>
            mutate(
              PACKET,
              (packet) => {
                const row = (packet.reruns as Rows).find((entry) => entry.path === RERUN)!;
                row.machineIdentity = identity;
              },
              () =>
                mutate(
                  LEDGER,
                  (ledger) => {
                    ledger.provenIdentityRunIds = [
                      run30014,
                      ...(ledger.provenIdentityRunIds as string[]),
                    ];
                    ledger.unprovenIdentityRunIds = (
                      ledger.unprovenIdentityRunIds as string[]
                    ).filter((id) => id !== run30014);
                  },
                  () => {
                    expect(check).toThrow();
                    expect(verifyExit()).toBe(1);
                  },
                ),
            ),
        ),
    );
  });

  it('fails a same-machine rerun that gives the witness a measured identity', () => {
    mutate(
      SAME,
      (rerun) => {
        rerun.witnessMachineIdentity = measuredIdentity();
      },
      () => {
        expect(check).toThrow();
        expect(verifyExit()).toBe(1);
      },
    );
  });
});
