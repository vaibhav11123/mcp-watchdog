#!/usr/bin/env node
/**
 * `npm run harness` — probe the labelled corpus and print the number.
 *
 * Exit codes: 0 measured and inside the gate, 1 measured but outside it,
 * 2 the corpus or the arguments were unusable.
 */

import path from 'node:path';
import { CorpusError, loadCorpus } from './manifest';
import {
  columnWidths,
  formatEntryLine,
  formatHeader,
  formatPercent,
  formatSummary,
} from './report';
import { runCorpus } from './run';
import type { HarnessReport } from './types';

const DEFAULT_MANIFEST = path.join(__dirname, '..', 'corpus', 'manifest.json');

export interface CliOptions {
  json: boolean;
  help: boolean;
  manifestPath: string;
  only?: string[];
  minDetection: number;
  maxFpRate: number;
}

export interface GateResult {
  passed: boolean;
  minDetection: number;
  maxFpRate: number;
  reasons: string[];
}

const USAGE = `MCP Watchdog detection harness

  npm run harness                 probe the shipped corpus and print the rates
  npm run harness -- --json       the same measurement as JSON
  npm run harness -- --only <ids> probe only these comma-separated entry ids
  npm run harness -- --manifest <path>
  npm run harness -- --min-detection 0.9 --max-fp-rate 0

Gate: the command exits non-zero when a healthy entry is flagged or the
detection rate falls below --min-detection (default 0).`;

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    json: false,
    help: false,
    manifestPath: DEFAULT_MANIFEST,
    minDetection: 0,
    maxFpRate: 0,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--manifest' && argv[i + 1]) opts.manifestPath = path.resolve(argv[++i]!);
    else if (arg === '--only' && argv[i + 1]) {
      opts.only = argv[++i]!.split(',')
        .map((id) => id.trim())
        .filter(Boolean);
    } else if (arg === '--min-detection' && argv[i + 1]) opts.minDetection = Number(argv[++i]);
    else if (arg === '--max-fp-rate' && argv[i + 1]) opts.maxFpRate = Number(argv[++i]);
    else throw new UsageError(`unknown argument: ${arg}`);
  }
  for (const [name, value] of [
    ['--min-detection', opts.minDetection],
    ['--max-fp-rate', opts.maxFpRate],
  ] as const) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new UsageError(`${name} must be a number between 0 and 1`);
    }
  }
  return opts;
}

export class UsageError extends Error {}

/** Print a repo-relative corpus path when the corpus sits under the working directory. */
function displayPath(target: string): string {
  const relative = path.relative(process.cwd(), target);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : target;
}

export function evaluateGate(report: HarnessReport, opts: CliOptions): GateResult {
  const reasons: string[] = [];
  if (report.falsePositiveRate > opts.maxFpRate) {
    const flagged = report.results
      .filter((r) => r.verdict === 'false_positive')
      .map((r) => r.entry.id)
      .join(', ');
    reasons.push(
      `false-positive rate ${formatPercent(report.falsePositiveRate)} exceeds ${formatPercent(opts.maxFpRate)} (${flagged})`,
    );
  }
  if (report.detectionRate < opts.minDetection) {
    reasons.push(
      `detection rate ${formatPercent(report.detectionRate)} is below ${formatPercent(opts.minDetection)}`,
    );
  }
  return {
    passed: reasons.length === 0,
    minDetection: opts.minDetection,
    maxFpRate: opts.maxFpRate,
    reasons,
  };
}

export async function main(argv: string[]): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  let corpus;
  try {
    corpus = loadCorpus(opts.manifestPath);
  } catch (err) {
    const message = err instanceof CorpusError ? err.message : String(err);
    process.stderr.write(`cannot use corpus: ${message}\n`);
    return 2;
  }

  if (opts.only) {
    const known = new Set(corpus.entries.map((e) => e.id));
    const unknown = opts.only.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      process.stderr.write(`unknown entry id(s): ${unknown.join(', ')}\n`);
      return 2;
    }
  }

  const corpusSource = displayPath(corpus.source);
  const selected = opts.only
    ? corpus.entries.filter((entry) => opts.only?.includes(entry.id))
    : corpus.entries;
  const widths = columnWidths(selected);
  const stream = !opts.json;
  if (stream) {
    process.stdout.write(
      `${formatHeader({
        corpusSource,
        entries: selected.length,
        healthy: selected.filter((entry) => entry.label === 'healthy').length,
        faulty: selected.filter((entry) => entry.label === 'faulty').length,
      })}\n`,
    );
  }
  const report = await runCorpus(corpus, {
    only: opts.only,
    corpusSource,
    onResult: (result) => {
      if (!stream) return;
      if (result === undefined) return;
      process.stdout.write(`${formatEntryLine(result, widths)}\n`);
    },
  });
  const gate = evaluateGate(report, opts);

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ...report, gate }, null, 2)}\n`);
  } else {
    process.stdout.write(`\n${formatSummary(report)}\n`);
    process.stdout.write(
      `\ngate: ${gate.passed ? 'PASS' : 'FAIL'}${
        gate.passed
          ? ` (no healthy entry flagged; detection ${formatPercent(report.detectionRate)} ≥ ${formatPercent(gate.minDetection)})`
          : ` — ${gate.reasons.join('; ')}`
      }\n`,
    );
  }
  return gate.passed ? 0 : 1;
}

const invokedAsCli = (() => {
  const entry = process.argv[1]?.replace(/\\/g, '/') ?? '';
  return /detection-harness\/(?:src\/)?cli\.(?:ts|js)$/.test(entry);
})();

if (invokedAsCli) {
  void main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exit(1);
    });
}
