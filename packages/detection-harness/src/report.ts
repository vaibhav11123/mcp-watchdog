/**
 * Rendering: the printed report and the JSON report say the same thing.
 *
 * The CLI prints one entry line as each probe finishes and then the summary, so
 * a run shows its progress; `formatTextReport` is the same text in one string.
 */

import type { CorpusEntry, EntryResult, HarnessReport } from './types';

const VERDICT_TAG: Record<EntryResult['verdict'], string> = {
  true_positive: 'detected',
  true_negative: 'clean',
  false_positive: 'FALSE POSITIVE',
  false_negative: 'MISSED',
};

export interface ColumnWidths {
  id: number;
  label: number;
}

export function columnWidths(entries: CorpusEntry[]): ColumnWidths {
  return {
    id: Math.max(4, ...entries.map((entry) => entry.id.length)),
    label: Math.max(7, ...entries.map((entry) => labelFor(entry).length)),
  };
}

function labelFor(entry: CorpusEntry): string {
  return entry.label === 'faulty' ? `faulty:${entry.class}` : 'healthy';
}

export function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

export interface HeaderInfo {
  corpusSource: string;
  entries: number;
  healthy: number;
  faulty: number;
}

export function formatHeader(info: HeaderInfo): string {
  return [
    'MCP Watchdog detection harness',
    `corpus: ${info.corpusSource}`,
    `entries: ${info.entries} (${info.healthy} healthy, ${info.faulty} faulty) · probe pack: availability + catalog-consistency`,
    '',
  ].join('\n');
}

export function formatEntryLine(result: EntryResult, widths: ColumnWidths): string {
  return `  ${VERDICT_TAG[result.verdict].padEnd(14)} ${result.entry.id.padEnd(widths.id)}  ${labelFor(result.entry).padEnd(widths.label)}  ${result.outcome.detail}`;
}

export function formatSummary(report: HarnessReport): string {
  const { counts } = report;
  const lines: string[] = [];

  lines.push(
    `detection rate       ${counts.truePositives}/${counts.faulty}  ${formatPercent(report.detectionRate)}   (flagged faulty / faulty)`,
  );
  lines.push(
    `false-positive rate  ${counts.falsePositives}/${counts.healthy}  ${formatPercent(report.falsePositiveRate)}   (flagged healthy / healthy)`,
  );
  lines.push(
    `class accuracy       ${counts.classMatched}/${counts.classChecked}  ${
      counts.classChecked === 0 ? 'n/a' : formatPercent(counts.classMatched / counts.classChecked)
    }   (watchdog causeId matched the labelled class)`,
  );

  const missed = report.results.filter((r) => r.verdict === 'false_negative');
  const falsePositives = report.results.filter((r) => r.verdict === 'false_positive');
  lines.push('');
  lines.push(
    `missed          ${missed.length === 0 ? 'none' : missed.map((r) => r.entry.id).join(', ')}`,
  );
  lines.push(
    `false positives ${falsePositives.length === 0 ? 'none' : falsePositives.map((r) => r.entry.id).join(', ')}`,
  );
  if (counts.entries > 0) {
    lines.push('');
    lines.push(
      `one entry is ${formatPercent(1 / Math.max(counts.faulty, counts.healthy))} of a rate at this corpus size: read the counts, not just the percentages.`,
    );
  }
  return lines.join('\n');
}

export function formatTextReport(report: HarnessReport): string {
  const widths = columnWidths(report.results.map((result) => result.entry));
  const entryLines = report.results.map((result) => formatEntryLine(result, widths));
  const header: HeaderInfo = {
    corpusSource: report.corpusSource,
    entries: report.counts.entries,
    healthy: report.counts.healthy,
    faulty: report.counts.faulty,
  };
  return `${formatHeader(header)}${entryLines.join('\n')}\n\n${formatSummary(report)}`;
}
