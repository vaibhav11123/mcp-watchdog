import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { verifySwarm } from '../../../packages/reliability-bench/src/swarm/verify';

const VERIFY_MODULE = path.resolve(
  __dirname,
  '../../../packages/reliability-bench/src/swarm/verify.ts',
);

function honestInput() {
  return {
    claims: [
      {
        id: 'SWARM-001',
        status: 'unmeasured',
        statement: 'concurrency can amplify MCP startup cost.',
      },
    ],
    packets: [
      {
        runId: 'run-fail',
        machineId: 'cursor-cloud-agent-vm',
        kind: 'runtime',
        label: 'runtime',
        verdict: 'FAIL',
        discoverySeed: 11,
        confirmationSeed: 29,
        source: 'capture',
      },
    ],
    ledgerRunIds: ['run-fail'],
    curves: [{ machineIds: ['cursor-cloud-agent-vm'] }],
    texts: ['Forty-request capture-server pilot. Not a general effectiveness result.'],
  };
}

describe('swarm verify', () => {
  it('accepts unmeasured claims and keeps authentic failed runs visible', () => {
    const result = verifySwarm(honestInput());
    expect(result.ok).toBe(true);
    expect(result.visibleFailedRunIds).toEqual(['run-fail']);
  });

  it('rejects an unsupported claim', () => {
    const input = honestInput();
    input.claims = [
      {
        id: 'SWARM-001',
        status: 'supported',
        statement: 'concurrency can amplify MCP startup cost.',
        runIds: [],
      },
    ];
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/unsupported claim/i);
  });

  it('rejects a discovery seed reused as the confirmation seed', () => {
    const input = honestInput();
    input.packets[0]!.confirmationSeed = 11;
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/confirmation seed/i);
  });

  it('rejects a mixed-machine curve', () => {
    const input = honestInput();
    input.curves = [{ machineIds: ['cursor-cloud-agent-vm', 'other-machine'] }];
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/mixed-machine/i);
  });

  it('rejects a pilot labelled as a general effectiveness result', () => {
    const input = honestInput();
    input.texts = ['Forty-request pilot is a general effectiveness result.'];
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/pilot|general effectiveness/i);
  });

  it('rejects a claim that testing proved a third-party runtime cannot fail', () => {
    const input = honestInput();
    input.texts = ['The unit suite proved Claude cannot fail.'];
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/cannot fail/i);
  });

  it('rejects a simulateProtocolTrace result labelled as a runtime finding', () => {
    const input = honestInput();
    input.packets[0]!.source = 'simulateProtocolTrace';
    input.packets[0]!.label = 'runtime';
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/simulateProtocolTrace|runtime finding/i);
  });

  it('fails closed when an authentic failed run is hidden from the ledger', () => {
    const input = honestInput();
    input.ledgerRunIds = [];
    const result = verifySwarm(input);
    expect(result.ok).toBe(false);
    expect(result.reasons.join(' ')).toMatch(/failed run|visible/i);
  });

  it('keeps the verifier importable without the vscode module', () => {
    const source = fs.readFileSync(VERIFY_MODULE, 'utf8');
    expect(source).not.toMatch(/from ['"]vscode['"]/);
    expect(source).not.toMatch(/require\(['"]vscode['"]\)/);
  });
});
