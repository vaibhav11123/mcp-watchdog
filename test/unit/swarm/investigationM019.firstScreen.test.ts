import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { claimReading } from '../../../packages/reliability-bench/src/swarm/claimReadings';
import { HTML_REL } from '../../../packages/reliability-bench/src/swarm/investigationM019';
import {
  HISTORICAL_NOTICE,
  RESULTS_REL,
} from '../../../packages/reliability-bench/src/swarm/reportM018';

const REPO = path.resolve(__dirname, '../../..');
const WITNESS = 'reports/swarm-study/witnesses/gemini-cli-filesystem-private-leak.json';
const MINIMIZED = 'reproductions/swarm-study/witnesses/minimized-schedule.json';
const RUNS = 'reproductions/swarm-study/station3/runs';
const CLAIMS = 'reports/swarm-study/claims-recomputed.json';

type Json = Record<string, unknown>;

function readJson(rel: string): Json {
  return JSON.parse(fs.readFileSync(path.join(REPO, rel), 'utf8')) as Json;
}

function firstScreen(): string {
  const page = fs.readFileSync(path.join(REPO, HTML_REL), 'utf8');
  return page.slice(0, page.indexOf('id="replay"'));
}

function ops(steps: unknown): string {
  return Array.isArray(steps) ? steps.map((step) => String((step as Json).op)).join(',') : '';
}

/** The steps a run's source packet records it executed, or '' when it records none. */
function executedOps(runId: string): string {
  const run = readJson(`${RUNS}/${runId}/packet.json`);
  const source = readJson(String(run.sourcePath));
  const execution = source.execution as Json | undefined;
  if (execution?.steps) {
    return ops(execution.steps);
  }
  const confirmation = (source.confirmation as Json | undefined)?.execution as Json | undefined;
  if (confirmation?.steps) {
    return ops(confirmation.steps);
  }
  const violated = (source.executions as Json[] | undefined)?.find((row) => row.violated === true);
  return ops(violated?.steps);
}

describe('M019 first screen states the finding as the packets record it', () => {
  it('puts the reproductions on one 2-step schedule only when every one ran it', () => {
    const minimized = ops((readJson(MINIMIZED).schedule as Json).steps);
    const runIds = (readJson(WITNESS).reproductionRate as Json).runIds as string[];
    const everyRunMinimized = runIds.every((runId) => executedOps(runId) === minimized);
    expect(firstScreen().includes('all on one 2-step schedule')).toBe(everyRunMinimized);
    expect(firstScreen()).toContain(`${runIds.length} reproductions (not independent samples)`);
  });

  it('states the SWARM-011 reading in place of the recorded statement', () => {
    const claim = (readJson(CLAIMS).claims as Record<string, Json>)['SWARM-011']!;
    const reading = claimReading('SWARM-011', String(claim.status), String(claim.statement));
    expect(firstScreen()).toContain(reading.statement);
    expect(firstScreen()).not.toContain(String(claim.statement).replace(/\.$/, ''));
  });
});

describe('M018 and M019 outputs are labelled as a historical record', () => {
  it('opens the page with the historical notice before the finding', () => {
    const screen = firstScreen();
    const notice = screen.indexOf('data-notice="historical"');
    expect(notice).toBeGreaterThan(-1);
    expect(notice).toBeLessThan(screen.indexOf('data-first-screen'));
    expect(screen).toContain(HISTORICAL_NOTICE.title);
    expect(screen).toContain(HISTORICAL_NOTICE.body);
  });

  it('labels the video as a generated evidence replay', () => {
    const page = fs.readFileSync(path.join(REPO, HTML_REL), 'utf8');
    expect(page).toContain('03 Generated evidence replay');
    expect(page).not.toMatch(/reproduction recording/i);
  });

  it('opens RESULTS.md with the historical notice under the title', () => {
    const lines = fs.readFileSync(path.join(REPO, RESULTS_REL), 'utf8').split('\n');
    expect(lines.slice(0, 3)).toEqual([
      '# Swarm Observatory results',
      '',
      `> **${HISTORICAL_NOTICE.title}.** ${HISTORICAL_NOTICE.body}`,
    ]);
  });
});
