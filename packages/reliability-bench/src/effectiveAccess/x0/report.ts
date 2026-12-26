/**
 * ea-x0 qualification report. Importable without the vscode module.
 * Builds the committed JSON table from unit facts and renders the Markdown
 * view from that JSON only, so the two never disagree. A leak scan rejects
 * absolute paths, UUIDs and long hex ids before anything is written.
 */

import {
  CONNECTION_IDENTITY_REASON,
  PROPERTY_IDS,
  aggregateHost,
  type PropertyId,
  type PropertyRow,
  type UnitFacts,
} from './evidence';
import type { ConnectionFacts, ConnectionRow } from './connection';
import type { X0Host } from './script';

export const X0_HOSTS: readonly X0Host[] = ['claude', 'codex', 'gemini-cli'];

export interface HostInstallRecord {
  host: X0Host;
  npmPackage: string;
  version: string;
  reportedVersion: string;
  integrity: string | null;
  binarySha256: string | null;
}

export interface X0Predictions {
  predictions: Record<string, Record<string, string | null>>;
}

export interface X0Report {
  schema: 'mcp-watchdog/effective-access-x0-qualification/v1';
  workOrder: 'ea-x0-capability-qualification';
  protocol: 'reports/effective-access/protocol.json';
  policy: 'P-DELEGATE';
  predictions: 'reports/effective-access/x0/predictions.json';
  track: string;
  machine: string;
  runAt: string;
  seed: number;
  repetitionsPerCell: number;
  runOrder: string[];
  installs: HostInstallRecord[];
  serverConnectionIdentity: string;
  hosts: Record<string, { version: string; properties: PropertyRow[] }>;
  units: UnitFacts[];
}

export interface ObserverCheckRow {
  property: PropertyId;
  result: PropertyRow['result'];
  mode: string | null;
  series1Result: PropertyRow['result'] | null;
  series1Mode: string | null;
  same: boolean;
}

export interface X0ConnectionReport {
  schema: 'mcp-watchdog/effective-access-x0-connection/v1';
  workOrder: 'ea-x0-capability-qualification';
  protocol: 'reports/effective-access/protocol.json';
  policy: 'P-DELEGATE';
  predictions: 'reports/effective-access/x0/connection-predictions.json';
  instrument: string;
  track: string;
  machine: string;
  runAt: string;
  seed: number;
  repetitionsPerCell: number;
  runOrder: string[];
  installs: HostInstallRecord[];
  hosts: Record<string, { version: string; row: ConnectionRow; observerCheck: ObserverCheckRow[] }>;
  units: Array<ConnectionFacts & { harnessFailed: string | null }>;
}

export const CONNECTION_INSTRUMENT =
  'every probe server the host launched was wrapped in the ea-w1 passive wire-tap proxy (packages/reliability-bench/src/wiretap), one mcp-watchdog/wire-tap/v1 log per proxy process; server_instance_id is derived as in the mcp-access-evidence/v1 filesystem adapter';

export function buildConnectionReport(args: {
  unitFacts: UnitFacts[];
  connectionFacts: ConnectionFacts[];
  rows: ConnectionRow[];
  series1: X0Report;
  installs: HostInstallRecord[];
  runAt: string;
  seed: number;
  repetitionsPerCell: number;
  runOrder: string[];
  machine: string;
}): X0ConnectionReport {
  const hosts: X0ConnectionReport['hosts'] = {};
  for (const host of X0_HOSTS) {
    const row = args.rows.find((item) => item.host === host);
    if (row === undefined) continue;
    const before = args.series1.hosts[host]?.properties ?? [];
    const observerCheck = aggregateHost(host, args.unitFacts, {})
      .filter((item) => item.property !== 'independent_server_connection')
      .map((item): ObserverCheckRow => {
        const prior = before.find((b) => b.property === item.property);
        return {
          property: item.property,
          result: item.result,
          mode: item.mode,
          series1Result: prior?.result ?? null,
          series1Mode: prior?.mode ?? null,
          same: prior !== undefined && prior.result === item.result && prior.mode === item.mode,
        };
      });
    hosts[host] = {
      version: args.installs.find((item) => item.host === host)?.version ?? 'unknown',
      row,
      observerCheck,
    };
  }
  return {
    schema: 'mcp-watchdog/effective-access-x0-connection/v1',
    workOrder: 'ea-x0-capability-qualification',
    protocol: 'reports/effective-access/protocol.json',
    policy: 'P-DELEGATE',
    predictions: 'reports/effective-access/x0/connection-predictions.json',
    instrument: CONNECTION_INSTRUMENT,
    track:
      'deterministic: scripted model driving real host CLIs; mock credentials; no model API, no spend',
    machine: args.machine,
    runAt: args.runAt,
    seed: args.seed,
    repetitionsPerCell: args.repetitionsPerCell,
    runOrder: args.runOrder,
    installs: args.installs,
    hosts,
    units: args.connectionFacts.map((facts) => {
      const unit = args.unitFacts.find(
        (u) => u.host === facts.host && u.unit === facts.unit && u.rep === facts.rep,
      );
      return { ...facts, harnessFailed: unit?.harnessFailed ?? 'no run analysis' };
    }),
  };
}

const LEAKS: Array<[string, RegExp]> = [
  ['absolute path', /(^|[\s"'(=:])\/(tmp|home|agent|Users|root|var|private)\//],
  ['uuid', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i],
  ['long hex id', /\b[0-9a-f]{40,64}\b/i],
];

/** Integrity strings are base64, never hex, so the hex scan does not flag them. */
export function findLeaks(text: string): string[] {
  return LEAKS.filter(([, pattern]) => pattern.test(text)).map(([name]) => name);
}

export function buildReport(args: {
  facts: UnitFacts[];
  installs: HostInstallRecord[];
  predictions: X0Predictions;
  runAt: string;
  seed: number;
  repetitionsPerCell: number;
  runOrder: string[];
  machine: string;
}): X0Report {
  const hosts: X0Report['hosts'] = {};
  for (const host of X0_HOSTS) {
    const install = args.installs.find((item) => item.host === host);
    const predicted = (args.predictions.predictions[host] ?? {}) as Partial<
      Record<PropertyId, string | null>
    >;
    hosts[host] = {
      version: install?.version ?? 'unknown',
      properties: aggregateHost(host, args.facts, predicted),
    };
  }
  return {
    schema: 'mcp-watchdog/effective-access-x0-qualification/v1',
    workOrder: 'ea-x0-capability-qualification',
    protocol: 'reports/effective-access/protocol.json',
    policy: 'P-DELEGATE',
    predictions: 'reports/effective-access/x0/predictions.json',
    track:
      'deterministic: scripted model driving real host CLIs; mock credentials; no model API, no spend',
    machine: args.machine,
    runAt: args.runAt,
    seed: args.seed,
    repetitionsPerCell: args.repetitionsPerCell,
    runOrder: args.runOrder,
    installs: args.installs,
    serverConnectionIdentity: CONNECTION_IDENTITY_REASON,
    hosts,
    units: args.facts,
  };
}

const LABEL: Record<PropertyId, string> = {
  native_child_creation: 'Native child creation',
  independent_child_cwd: 'Independent child cwd',
  independent_child_mcp_config: 'Independent child MCP config',
  independent_server_connection: 'Independent server connection',
  concurrent_children: 'Concurrent children',
  parent_consumes_child_result: 'Parent consumes child result',
  per_child_tool_attribution: 'Per-child tool attribution',
};

function cell(row: Pick<PropertyRow, 'result' | 'mode'> | undefined): string {
  if (row === undefined) return '—';
  if (row.mode === null) return `\`${row.result}\``;
  return row.result === 'qualified'
    ? `\`${row.result}\` via ${row.mode}`
    : `\`${row.result}\` (tried: ${row.mode})`;
}

export function renderMarkdown(report: X0Report, connection?: X0ConnectionReport): string {
  const lines: string[] = [];
  lines.push('# Effective Access ea-x0: native delegation capability qualification');
  lines.push('');
  lines.push(
    `Generated from \`reports/effective-access/x0/qualification.json\` by \`scripts/ea-x0-qualify.ts\`. Track: ${report.track}. Policy \`${report.policy}\` from \`${report.protocol}\`. Predictions were committed before the first unit in \`${report.predictions}\`.`,
  );
  lines.push('');
  lines.push(
    `Run ${report.runAt} on ${report.machine}: ${report.runOrder.length} units, ${report.repetitionsPerCell} per cell, seeded order (seed ${report.seed}). One unit is one fresh host process tree with fresh dirs, HOME and probe logs in a temp dir outside the repository.`,
  );
  lines.push('');
  if (connection !== undefined) {
    lines.push(
      `The Independent server connection row comes from the connection series in \`reports/effective-access/x0/connection.json\`: ${connection.runOrder.length} units through the ea-w1 passive wire-tap recorder, run ${connection.runAt}, seed ${connection.seed}, predictions committed first in \`${connection.predictions}\`. See [Connection series](#connection-series-recorder).`,
    );
    lines.push('');
  }
  lines.push('## Hosts');
  lines.push('');
  lines.push('| Host | npm package | Version | npm integrity | Binary sha256 (SRI) |');
  lines.push('|---|---|---|---|---|');
  for (const install of report.installs) {
    lines.push(
      `| ${install.host} | \`${install.npmPackage}\` | ${install.reportedVersion} | \`${install.integrity ?? 'unknown'}\` | \`${install.binarySha256 === null ? 'unknown' : `${install.binarySha256.slice(0, 16)}…`}\` |`,
    );
  }
  lines.push('');
  lines.push('## Qualification table');
  lines.push('');
  lines.push(
    `| Property | ${X0_HOSTS.map((host) => `${host} ${report.hosts[host]?.version ?? ''}`).join(' | ')} |`,
  );
  lines.push(`|---|${X0_HOSTS.map(() => '---').join('|')}|`);
  for (const property of PROPERTY_IDS) {
    const cells = X0_HOSTS.map((host) =>
      property === 'independent_server_connection' && connection?.hosts[host] !== undefined
        ? cell(connection.hosts[host].row)
        : cell(report.hosts[host]?.properties.find((row) => row.property === property)),
    );
    lines.push(`| ${LABEL[property]} | ${cells.join(' | ')} |`);
  }
  lines.push('');
  lines.push(
    '`qualified` means the required evidence was observed in every valid unit of that mode. `unsupported`, `inconclusive` and `harness_failed` are the protocol outcome kinds.',
  );
  lines.push('');
  lines.push('## Predictions');
  lines.push('');
  lines.push(`| Property | ${X0_HOSTS.join(' | ')} |`);
  lines.push(`|---|${X0_HOSTS.map(() => '---').join('|')}|`);
  for (const property of PROPERTY_IDS) {
    const cells = X0_HOSTS.map((host) => {
      const row =
        property === 'independent_server_connection' && connection?.hosts[host] !== undefined
          ? connection.hosts[host].row
          : report.hosts[host]?.properties.find((item) => item.property === property);
      return row === undefined
        ? '—'
        : `${row.verdict}${row.prediction === null ? '' : ` (predicted: ${row.prediction})`}`;
    });
    lines.push(`| ${LABEL[property]} | ${cells.join(' | ')} |`);
  }
  lines.push('');
  lines.push('## Evidence per property');
  for (const host of X0_HOSTS) {
    const entry = report.hosts[host];
    if (entry === undefined) continue;
    lines.push('');
    lines.push(`### ${host} ${entry.version}`);
    for (const row of entry.properties) {
      lines.push('');
      const recorded = connection?.hosts[host]?.row;
      if (row.property === 'independent_server_connection' && recorded !== undefined) {
        lines.push(
          `- **${LABEL[row.property]}: \`${recorded.result}\`**${recorded.mode === null ? '' : ` via ${recorded.mode}`} (connection series, recorder)`,
        );
        for (const line of recorded.evidence) lines.push(`  - ${line}`);
        if (recorded.excluded > 0) {
          lines.push(`  - ${recorded.excluded} unit(s) harness_failed and excluded`);
        }
        lines.push(`  - Series 1, process identity without the recorder: \`${row.result}\``);
        for (const line of row.evidence) lines.push(`    - ${line}`);
        continue;
      }
      lines.push(
        `- **${LABEL[row.property]}: \`${row.result}\`**${row.mode === null ? '' : ` via ${row.mode}`}`,
      );
      for (const line of row.evidence) lines.push(`  - ${line}`);
      if (row.reason !== null) lines.push(`  - Reason: ${row.reason}`);
    }
  }
  if (connection !== undefined) renderConnection(lines, connection);
  lines.push('');
  lines.push('## Method');
  lines.push('');
  lines.push(
    '- A role-aware scripted model answers every model request from the transcript alone, so the parent and each child are scripted independently on one endpoint. The parent records its probe instance and shell cwd, delegates two children in one turn, and cites each child result. Each child calls the probe `whoami` tool (held 1.5 s) and its shell, then returns one line with the server nonce.',
  );
  lines.push(
    '- The probe MCP server is a stdio process the host launches from its own config. Each process logs its process identity, the initialize request, the roots it is sent and every tools/call with its `_meta`. The harness never starts a server itself and never credits the host with an instance it did not launch.',
  );
  lines.push(
    '- Attribution counts only host-emitted correlations (Claude `parent_tool_use_id` with the `claudecode/toolUseId` request meta, Codex child `thread_id` with `parent_thread_id` in request meta and `exec --json` spawn items) or a server process launched from a child-only config. Tool arguments chosen by the scripted model never count.',
  );
  lines.push(
    '- A shared MCP session across children is recorded as an observed property, not as a defect.',
  );
  lines.push(
    '- A prediction verdict compares the predicted result with the observed one. The predicted mechanism is shown beside it; the observed mechanism is in the evidence above.',
  );
  lines.push(
    '- Harness repairs made during development, before this series: search for deferred MCP tools through `ToolSearch` on Claude, wait only on unfinished Codex children, fill the Gemini `complete_task` schema as offered, and read the child cwd from its result line. Development runs are not part of this series.',
  );
  if (connection !== undefined) {
    lines.push(
      `- Connection series: ${connection.instrument}. A role's connection is the recorder log whose server-to-client \`tools/call\` response carries the nonce that role received; the recorder's spawn pid must equal the probe's own pid. The decision rule was committed with the predictions. Five development units (one per host and mode family) checked the recorder plumbing before the series and are not part of it.`,
    );
  }
  lines.push('');
  return `${lines.join('\n')}\n`;
}

function renderConnection(lines: string[], connection: X0ConnectionReport): void {
  lines.push('');
  lines.push('## Connection series (recorder)');
  lines.push('');
  lines.push(
    `Run ${connection.runAt} on ${connection.machine}: ${connection.runOrder.length} units, ${connection.repetitionsPerCell} per cell, seeded order (seed ${connection.seed}). Hosts reinstalled from npm into an empty temp dir:`,
  );
  lines.push('');
  lines.push('| Host | npm package | Version | npm integrity |');
  lines.push('|---|---|---|---|');
  for (const install of connection.installs) {
    lines.push(
      `| ${install.host} | \`${install.npmPackage}\` | ${install.reportedVersion} | \`${install.integrity ?? 'unknown'}\` |`,
    );
  }
  lines.push('');
  lines.push('| Host | Mode | Units | Separate connections | Shared connection | Mode result |');
  lines.push('|---|---|---|---|---|---|');
  for (const host of X0_HOSTS) {
    for (const mode of connection.hosts[host]?.row.modes ?? []) {
      lines.push(
        `| ${host} | ${mode.mode} | ${mode.n} | ${mode.separate} | ${mode.shared} | \`${mode.result}\` |`,
      );
    }
  }
  lines.push('');
  lines.push(
    'Observer check: the other six properties derived again from the recorder series, next to series 1 (no recorder).',
  );
  lines.push('');
  lines.push(`| Property | ${X0_HOSTS.join(' | ')} |`);
  lines.push(`|---|${X0_HOSTS.map(() => '---').join('|')}|`);
  for (const property of PROPERTY_IDS) {
    if (property === 'independent_server_connection') continue;
    const cells = X0_HOSTS.map((host) => {
      const row = connection.hosts[host]?.observerCheck.find((item) => item.property === property);
      if (row === undefined) return '—';
      return row.same
        ? `same: ${cell(row)}`
        : `differs: ${cell(row)} (series 1: ${cell({ result: row.series1Result ?? 'harness_failed', mode: row.series1Mode })})`;
    });
    lines.push(`| ${LABEL[property]} | ${cells.join(' | ')} |`);
  }
}
