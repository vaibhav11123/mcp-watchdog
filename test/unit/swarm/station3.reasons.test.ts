import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RESULTS_REL } from '../../../packages/reliability-bench/src/swarm/reportM018';
import { deriveStation3Runs } from '../../../packages/reliability-bench/src/swarm/station3Verify';

const REPO = path.resolve(__dirname, '../../..');
const RUNS = 'reproductions/swarm-study/station3/runs';
const CONTROL = 'reproductions/swarm-study/intervention/control.json';
const LIVE_ROUTES = 'reports/swarm-study/factory/live-routes.json';
const PLACEHOLDER = /\b(?:undefined|null|NaN)\b|\[object Object\]/i;

let root = '';

function storedRunPackets(): Array<Record<string, unknown>> {
  const dir = path.join(REPO, RUNS);
  return fs
    .readdirSync(dir)
    .map(
      (runId) =>
        JSON.parse(fs.readFileSync(path.join(dir, runId, 'packet.json'), 'utf8')) as Record<
          string,
          unknown
        >,
    );
}

function mutateJson(rel: string, change: (value: Record<string, unknown>) => void): () => void {
  const abs = path.join(root, rel);
  const original = fs.readFileSync(abs, 'utf8');
  const value = JSON.parse(original) as Record<string, unknown>;
  change(value);
  fs.writeFileSync(abs, JSON.stringify(value, null, 2));
  return () => fs.writeFileSync(abs, original);
}

function derivedRun(runId: string): Record<string, unknown> {
  const row = deriveStation3Runs(root).find((candidate) => candidate.runId === runId);
  expect(row).toBeDefined();
  return row as unknown as Record<string, unknown>;
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'station3-reasons-'));
  for (const rel of ['reports/swarm-study', 'reproductions/swarm-study']) {
    fs.cpSync(path.join(REPO, rel), path.join(root, rel), { recursive: true });
  }
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Station 3 ledger text', () => {
  it('stores no placeholder text in any run reason, host, or label', () => {
    const packets = storedRunPackets();
    expect(packets.length).toBeGreaterThan(0);
    for (const packet of packets) {
      for (const field of ['reason', 'host', 'label']) {
        expect(String(packet[field]), `${String(packet.runId)} ${field}`).not.toMatch(PLACEHOLDER);
      }
    }
  });

  it('derives no placeholder text in any run reason, host, or label', () => {
    for (const row of deriveStation3Runs(REPO)) {
      expect(row.reason, row.runId).not.toMatch(PLACEHOLDER);
      expect(row.host, row.runId).not.toMatch(PLACEHOLDER);
      expect(row.label, row.runId).not.toMatch(PLACEHOLDER);
    }
  });

  it('keeps placeholder text out of RESULTS.md', () => {
    const markdown = fs.readFileSync(path.join(REPO, RESULTS_REL), 'utf8');
    const hits = markdown.split('\n').filter((line) => PLACEHOLDER.test(line));
    expect(hits).toEqual([]);
  });

  it('names the seed when an execution has no schedule id', () => {
    expect(derivedRun('m015-control').reason).toBe(
      'confineRoots false: filesystem_private_leak on seed 15015',
    );
  });

  it('prefers the schedule id when the execution records one', () => {
    const restore = mutateJson(CONTROL, (packet) => {
      (packet.execution as Record<string, unknown>).scheduleId = 'private-sibling-read-0';
    });
    try {
      expect(derivedRun('m015-control').reason).toBe(
        'confineRoots false: filesystem_private_leak on private-sibling-read-0',
      );
    } finally {
      restore();
    }
  });

  it('says so when an execution records neither a schedule id nor a seed', () => {
    const restore = mutateJson(CONTROL, (packet) => {
      delete (packet.execution as Record<string, unknown>).seed;
    });
    try {
      const reason = String(derivedRun('m015-control').reason);
      expect(reason).toBe(
        'confineRoots false: filesystem_private_leak on a schedule with no recorded id or seed',
      );
      expect(reason).not.toMatch(PLACEHOLDER);
    } finally {
      restore();
    }
  });

  it('labels a live route without a model by its provider only', () => {
    expect(derivedRun('m024-ollama').host).toBe('ollama');
    const restore = mutateJson(LIVE_ROUTES, (packet) => {
      const ollama = packet.ollama as Record<string, unknown>;
      ollama.model = 'llama3.2:1b';
      delete ollama.outcome;
    });
    try {
      const row = derivedRun('m024-ollama');
      expect(row.host).toBe('ollama:llama3.2:1b');
      expect(row.reason).not.toMatch(PLACEHOLDER);
    } finally {
      restore();
    }
  });
});
