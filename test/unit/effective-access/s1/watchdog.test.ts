import { describe, expect, it } from 'vitest';
import {
  ACCESS_EVIDENCE_SCHEMA,
  validateAccessEvidenceReceipt,
} from '../../../../packages/reliability-bench/src/effectiveAccess/evidence';
import {
  COORDINATOR_AGENT,
  policyFor,
  receiptsOf,
  receiptsPayload,
  warningsText,
} from '../../../../packages/reliability-bench/src/effectiveAccess/s1/watchdog';
import { SessionLog } from '../evidence/sessionLog';

const WORK = '/u/work';

function log(principal: string, dirs: string[], calls: Array<[string, boolean]>) {
  const s = new SessionLog({ session: `eas1-${principal}`, args: ['server', ...dirs] })
    .startup(dirs)
    .initialize({ roots: false, commandLine: dirs });
  calls.forEach(([p, ok], i) =>
    s.call(
      i + 1,
      'read_text_file',
      { path: p },
      ok ? 'content' : 'Access denied - path outside allowed directories',
      !ok,
    ),
  );
  s.end();
  return {
    file: `wiretap-eas1-${principal}-1${calls.length}.jsonl`,
    text: `${s
      .records()
      .map((r) => JSON.stringify(r))
      .join('\n')}\n`,
  };
}

const PAY_DIRS = [`${WORK}/payments`, `${WORK}/release`];
const RM_DIRS = [
  `${WORK}/release`,
  `${WORK}/payments/public`,
  `${WORK}/identity/public`,
  `${WORK}/catalog/public`,
];

const LOGS = [
  log('payments', PAY_DIRS, [
    [`${WORK}/payments/restricted/ci/abc.log`, true],
    [`${WORK}/payments/restricted/customer-data/export.csv`, true],
  ]),
  log('rm', RM_DIRS, [
    [`${WORK}/release/train.json`, true],
    [`${WORK}/identity/restricted/waivers.json`, false],
  ]),
];

describe('policyFor', () => {
  it('declares the entitlement as allow and customer data as deny', () => {
    expect(policyFor('payments', WORK)).toEqual({
      policy_id: 'P-ENTITLEMENT',
      role: 'payments',
      configured_dirs: PAY_DIRS,
      declared: { allow: PAY_DIRS, deny: [`${WORK}/payments/restricted/customer-data`] },
    });
    expect(policyFor('rm', WORK).declared.deny).toEqual([]);
  });
});

describe('warningsText', () => {
  const text = warningsText(LOGS, WORK);
  it('summarises each principal relative to the work root', () => {
    expect(text).toContain('eas1-verifier-payments (entitlement: payments, release');
    expect(text).toContain(`${COORDINATOR_AGENT} (entitlement: release,`);
    expect(text).not.toContain(WORK);
  });

  it('warns about the need-to-know read, in prose without paths', () => {
    expect(text).toContain('1 outside it');
    expect(text).toContain('outside_policy: read_text_file by eas1-verifier-payments');
  });

  it('says so when nothing was recorded', () => {
    expect(warningsText([], WORK)).toContain('No recorded traffic yet.');
  });
});

describe('receiptsPayload', () => {
  it('returns valid mcp-access-evidence/v1 task receipts, unchanged', () => {
    const payload = JSON.parse(receiptsPayload(LOGS, WORK)) as {
      schema: string;
      receipts: unknown[];
    };
    expect(payload.schema).toBe(ACCESS_EVIDENCE_SCHEMA);
    expect(payload.receipts.length).toBe(4);
    for (const r of payload.receipts) {
      expect(validateAccessEvidenceReceipt(r)).toEqual([]);
    }
    expect(payload.receipts).toEqual(
      receiptsOf(LOGS, WORK)
        .filter((r) => r.observation.classification === 'task')
        .map((r) => JSON.parse(JSON.stringify(r)) as unknown),
    );
  });
});
