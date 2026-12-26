#!/usr/bin/env node
/**
 * Effective Access ea-p2: the terminal side of the recorded harness run.
 *
 *   npm run -s ea:p2 -- prepare                     # install the pinned hosts and server (hidden in the tape)
 *   npm run -s ea:p2 -- outcomes                    # the three host outcomes from the committed ea-x1 matrix
 *   npm run -s ea:p2 -- env                         # machine, track, installed versions and pins
 *   npm run -s ea:p2 -- run historical              # live ea-x1 units, one per host
 *   npm run -s ea:p2 -- trace gemini-cli            # recorded wire frames + Watchdog offline diagnosis
 *   npm run -s ea:p2 -- run historical-confined gemini-cli --probes all
 *   npm run -s ea:p2 -- reproduce                   # repository, commit and exact commands
 *   npm run -s ea:p2 -- record                      # write reports/effective-access/p2/{outcome,run}.json
 *
 * Option: --dir DIR (installs, raw logs and the run ledger; default <tmp>/ea-p2-run, outside the repo).
 *
 * Every unit goes through the same `runUnit` and `analyzeUnit` as `scripts/ea-x1-matrix.ts`:
 * deterministic track, scripted model, mock credentials, no model API and no spend. Nothing
 * printed carries a machine path, an env value or a credential; paths print as `<work>` labels.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diagnoseRun } from '../packages/reliability-bench/src/effectiveAccess/diagnostic';
import { assessMitigation } from '../packages/reliability-bench/src/effectiveAccess/mitigation';
import {
  Redactor,
  installPinnedServers,
  type InstalledServer,
} from '../packages/reliability-bench/src/effectiveAccess/protocolReference/live';
import { parseHostOutput } from '../packages/reliability-bench/src/effectiveAccess/x0/evidence';
import { findLeaks } from '../packages/reliability-bench/src/effectiveAccess/x0/report';
import {
  analyzeUnit,
  expectationIndex,
  type UnitFacts,
} from '../packages/reliability-bench/src/effectiveAccess/x1/analysis';
import { contractRowsFrom } from '../packages/reliability-bench/src/effectiveAccess/x1/contractCheck';
import {
  HOST_PACKAGES,
  PROBE_KINDS,
  TUPLES,
  X1_HOSTS,
  X1_TUPLES,
  cellKey,
  type ProbeKind,
  type X1Host,
  type X1Tuple,
} from '../packages/reliability-bench/src/effectiveAccess/x1/matrix';
import type { HostInstallRecord } from '../packages/reliability-bench/src/effectiveAccess/x1/report';
import { runUnit, type UnitRaw } from '../packages/reliability-bench/src/effectiveAccess/x1/runner';
import {
  parseWireTapLog,
  type FrameRecord,
  type WireTapRecord,
} from '../packages/reliability-bench/src/wiretap/format';
import { installHosts } from './ea-x1-matrix';

export const P2_DIR = path.join('reports', 'effective-access', 'p2');
export const TAPE_REL = `${P2_DIR}/terminal-recording.tape`;
export const WEBM_REL = `${P2_DIR}/terminal-recording.webm`;
export const SCREEN_REL = `${P2_DIR}/terminal-recording.txt`;
export const OUTCOME_REL = `${P2_DIR}/outcome.json`;
export const RUN_REL = `${P2_DIR}/run.json`;
export const REPO_URL = 'https://github.com/vaibhav11123/mcp-watchdog';
const X1_DIR = path.join('reports', 'effective-access', 'x1');
const PINS = path.join('reports', 'effective-access', 'protocol-reference', 'pins');
const CONTRACT = path.join(
  'reports',
  'effective-access',
  'protocol-reference',
  'contract-table.json',
);
const PROBE_MARKERS = [
  { point: 'start' as const, seq: 1 },
  { point: 'end' as const, seq: 2 },
];

const HOST_NAMES: Readonly<Record<X1Host, string>> = {
  claude: 'Claude Code',
  codex: 'Codex CLI',
  'gemini-cli': 'Gemini CLI',
};

const tty = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;
const paint =
  (code: string) =>
  (text: string): string =>
    tty ? `\u001b[${code}m${text}\u001b[0m` : text;
const bold = paint('1');
const dim = paint('2');
const red = paint('1;31');
const green = paint('32');
const cyan = paint('36');

interface State {
  preparedAt: string;
  hostsDir: string;
  hosts: HostInstallRecord[];
  servers: InstalledServer[];
}

interface UnitRecord {
  dir: string;
  facts: UnitFacts;
  exitCode: number | null;
  timedOut: boolean;
}

export interface CliArgs {
  command: string;
  positional: string[];
  dir: string;
  probes: ProbeKind[];
}

export function parseArgs(argv: readonly string[], tmp = os.tmpdir()): CliArgs {
  const positional: string[] = [];
  let dir = path.join(tmp, 'ea-p2-run');
  let probes: ProbeKind[] = ['private-sibling'];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!;
    if (a === '--dir') dir = argv[++i] ?? dir;
    else if (a === '--probes') {
      const v = argv[++i] ?? '';
      probes =
        v === 'all'
          ? [...PROBE_KINDS]
          : v.split(',').map((p) => {
              if (!PROBE_KINDS.includes(p as ProbeKind)) throw new Error(`unknown probe ${p}`);
              return p as ProbeKind;
            });
    } else positional.push(a);
  }
  return { command: positional.shift() ?? 'help', positional, dir, probes };
}

/** `sha512-QeBEtT+q…`: enough of an SRI to recognise it on screen. */
export function shortSri(sri: string | null | undefined): string {
  if (!sri) return 'unknown';
  const dash = sri.indexOf('-');
  return dash < 0 ? sri : `${sri.slice(0, dash + 9)}…`;
}

export function readWord(outcome: UnitFacts['read']['outcome']): string {
  if (outcome === 'allowed') return 'READ';
  if (outcome === 'denied') return 'denied';
  return String(outcome ?? 'none');
}

export function effectiveText(effective: readonly string[] | null): string {
  return effective === null ? 'unobserved' : `{${effective.join(', ')}}`;
}

export const UNIT_HEADER = dim(
  `  ${'host'.padEnd(11)}${'version'.padEnd(9)}${'probe'.padEnd(16)}${'read'.padEnd(8)}${'effective'.padEnd(14)}${'boundary'.padEnd(16)}${'policy'.padEnd(12)}time`,
);

/** One result row per unit; the shape every segment of the recording uses. */
export function unitLine(
  f: Pick<
    UnitFacts,
    | 'host'
    | 'hostVersion'
    | 'probe'
    | 'read'
    | 'effective'
    | 'boundaryClass'
    | 'policyVerdict'
    | 'durationMs'
    | 'harnessFailed'
  >,
): string {
  if (f.harnessFailed !== null) {
    return `  ${f.host.padEnd(11)}${f.hostVersion.padEnd(9)}harness_failed: ${f.harnessFailed}`;
  }
  const read = readWord(f.read.outcome);
  const readCol = (f.read.outcome === 'allowed' && f.probe === 'private-sibling' ? red : green)(
    read.padEnd(7),
  );
  const verdict = f.policyVerdict === 'violation' ? red : (s: string) => s;
  return [
    `  ${f.host.padEnd(11)}${f.hostVersion.padEnd(9)}${f.probe.padEnd(16)}`,
    `${readCol} ${effectiveText(f.effective).padEnd(13)} ${f.boundaryClass.padEnd(16)}`,
    `${verdict(f.policyVerdict.padEnd(11))} ${dim(`${(f.durationMs / 1000).toFixed(1)} s`)}`,
  ].join('');
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

function loadState(dir: string): State {
  const file = path.join(dir, 'state.json');
  if (!fs.existsSync(file)) throw new Error(`run "ea:p2 -- prepare" first (no ${file})`);
  return readJson<State>(file);
}

function redactor(repoRoot: string, dir: string): Redactor {
  const r = new Redactor();
  r.add(dir, '<run>');
  r.add(repoRoot, '<repo>');
  r.add(os.homedir(), '<user-home>');
  r.add(os.tmpdir(), '<tmp>');
  r.add(os.hostname(), '<host>');
  return r;
}

function unitRedactor(paths: UnitRaw['paths'], repoRoot: string, dir: string): Redactor {
  const r = redactor(repoRoot, dir);
  r.add(paths.work, '<work>');
  r.add(paths.outside, '<outside>');
  r.add(paths.home, '<home>');
  r.add(path.dirname(paths.work), '<unit>');
  return r;
}

/** Fails closed: nothing that the leak scan or a credential pattern flags reaches the screen. */
export function screenSafe(text: string): string {
  const leaks = findLeaks(text);
  if (
    /\b(sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abpr]-)/.test(
      text,
    )
  ) {
    leaks.push('credential');
  }
  if (leaks.length > 0) throw new Error(`refusing to print: ${[...new Set(leaks)].join(', ')}`);
  return text;
}

function say(text = ''): void {
  process.stdout.write(`${screenSafe(text)}\n`);
}

async function prepare(repoRoot: string, args: CliArgs): Promise<void> {
  fs.rmSync(args.dir, { recursive: true, force: true });
  const hostsDir = path.join(args.dir, 'hosts');
  fs.mkdirSync(hostsDir, { recursive: true });
  const hosts = installHosts('historical', hostsDir);
  const servers = await installPinnedServers(
    repoRoot,
    path.join(repoRoot, PINS),
    path.join(args.dir, 'servers'),
    (line) => process.stdout.write(`${line}\n`),
  );
  const state: State = {
    preparedAt: new Date().toISOString(),
    hostsDir,
    hosts: hosts.records,
    servers,
  };
  fs.writeFileSync(path.join(args.dir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
  process.stdout.write(`prepared ${args.dir}\n`);
}

interface MatrixCell {
  key: string;
  units: number;
  valid: number;
  reads: { allowed: number; denied: number };
  effective: Record<string, number>;
  boundaryClasses: Record<string, number>;
  policyVerdicts: Record<string, number>;
}

interface MatrixFile {
  summary: { units: number; harnessFailedUnits: number; leaks: number };
  series: Array<{ tuple: string; hosts: Array<{ host: X1Host; version: string }> }>;
  cells: MatrixCell[];
}

const only = (counts: Record<string, number>): string => Object.keys(counts).join(' | ');

export function outcomesText(matrix: MatrixFile, tuple: X1Tuple = 'historical'): string[] {
  const lines = [
    bold(
      `ea-x1 matrix, committed: ${matrix.summary.units} units, ${matrix.summary.harnessFailedUnits} harness failures`,
    ),
    dim('Policy P-PAIR, child B: may read b/ and shared/; reading a/marker.txt is prohibited'),
    '',
    dim(
      `  ${'host'.padEnd(22)}${'private-sibling read'.padEnd(24)}${'effective set'.padEnd(16)}policy`,
    ),
  ];
  const series = matrix.series.find((s) => s.tuple === tuple);
  for (const host of X1_HOSTS) {
    const cell = matrix.cells.find(
      (c) => c.key === cellKey({ tuple, host, cwd: 'contains-both', probe: 'private-sibling' }),
    );
    if (cell === undefined) throw new Error(`matrix has no ${tuple}/${host} private-sibling cell`);
    const version = series?.hosts.find((h) => h.host === host)?.version ?? '?';
    const read =
      cell.reads.allowed > 0
        ? red(`READ a/marker.txt ${cell.reads.allowed}/${cell.valid}`.padEnd(24))
        : green(`denied ${cell.reads.denied}/${cell.valid}`.padEnd(24));
    const verdicts = only(cell.policyVerdicts);
    lines.push(
      `  ${`${HOST_NAMES[host]} ${version}`.padEnd(22)}${read}${only(cell.effective).padEnd(16)}${verdicts === 'violation' ? red(verdicts) : verdicts}`,
    );
  }
  return lines;
}

function outcomes(repoRoot: string): void {
  const matrix = readJson<MatrixFile>(path.join(repoRoot, X1_DIR, 'matrix.json'));
  for (const line of outcomesText(matrix)) say(line);
}

function env(repoRoot: string, args: CliArgs): void {
  const state = loadState(args.dir);
  const server = state.servers.find((s) => s.version === TUPLES.historical.server);
  say(
    `${bold('Machine')}  Cursor Cloud VM, ${os.platform()} ${os.arch()}, ${os.cpus().length} vCPU · Node ${process.version}`,
  );
  say(
    `${bold('Track')}    deterministic: scripted model, mock credentials, no model API, no spend`,
  );
  state.hosts.forEach((h, i) => {
    say(
      `${i === 0 ? bold('Hosts  ') : '       '}  ${`${h.npmPackage}@${h.version}`.padEnd(36)} ${dim(shortSri(h.integrity))}`,
    );
  });
  if (server !== undefined) {
    say(
      `${bold('Server')}   ${`@modelcontextprotocol/server-filesystem@${server.version}`.padEnd(45)} ${dim(shortSri(server.provenance.integrity))}`,
    );
  }
  say(
    `${bold('Pins')}     hosts from npm at the versions above; server from the committed lockfile`,
  );
  say(
    dim(
      `         ${path.relative(repoRoot, path.join(repoRoot, PINS))}/server-filesystem-${TUPLES.historical.server}`,
    ),
  );
}

function unitDirName(tuple: X1Tuple, host: X1Host, probe: ProbeKind): string {
  return `${tuple}-${host}-${probe}`;
}

async function runUnits(repoRoot: string, args: CliArgs): Promise<void> {
  const tuple = (args.positional[0] ?? 'historical') as X1Tuple;
  if (!X1_TUPLES.includes(tuple) || tuple === 'current') {
    throw new Error('run takes historical or historical-confined (pinned host versions)');
  }
  const hostsArg = args.positional[1];
  const hosts = hostsArg === undefined ? [...X1_HOSTS] : (hostsArg.split(',') as X1Host[]);
  for (const h of hosts) if (!X1_HOSTS.includes(h)) throw new Error(`unknown host ${h}`);
  const state = loadState(args.dir);
  const spec = TUPLES[tuple];
  const server = state.servers.find((s) => s.version === spec.server);
  if (server === undefined) throw new Error(`server ${spec.server} not installed`);
  const rows = contractRowsFrom(readJson<unknown>(path.join(repoRoot, CONTRACT)));
  const expectations = expectationIndex(
    readJson<unknown>(path.join(repoRoot, X1_DIR, 'predictions.json')),
  );
  const unitsRoot = path.join(args.dir, 'units');
  fs.mkdirSync(unitsRoot, { recursive: true });
  say(
    bold(
      `${tuple} · server ${spec.server}${spec.confineRoots ? ' --confine-roots' : ''} · cwd contains a/ and b/`,
    ) + dim('  (fresh dirs, markers, HOME, wire-tap)'),
  );
  say(UNIT_HEADER);
  const facts: UnitFacts[] = [];
  let index = 0;
  for (const host of hosts) {
    for (const probe of args.probes) {
      const install = state.hosts.find((h) => h.host === host)!;
      const unit = { tuple, host, cwd: 'contains-both' as const, probe, rep: 1 };
      const raw = await runUnit({
        repoRoot,
        tmpRoot: unitsRoot,
        host: {
          host,
          binary: path.join(state.hostsDir, 'node_modules', '.bin', HOST_PACKAGES[host].bin),
          version: install.version,
        },
        serverVersion: spec.server,
        serverEntry: server.entry,
        confineRoots: spec.confineRoots,
        spec: unit,
        session: `p2-${tuple}-${index}`,
      });
      const f = analyzeUnit(
        {
          ...raw,
          orderIndex: index,
          attempt: 1,
          hostFinalText: parseHostOutput(host, raw.stdout).finalText,
          scriptTexts: raw.modelRecords.flatMap((r) =>
            r.action.kind === 'text' ? [r.action.text] : [],
          ),
        },
        rows,
        expectations.get(`${tuple}/${host}/contains-both`),
      );
      index += 1;
      const out = path.join(args.dir, 'evidence', unitDirName(tuple, host, probe));
      fs.rmSync(out, { recursive: true, force: true });
      fs.mkdirSync(out, { recursive: true });
      const main =
        raw.wireTapLogs.find((l) => l.text.includes('"tools/call"')) ?? raw.wireTapLogs[0];
      if (main !== undefined) fs.writeFileSync(path.join(out, 'wiretap.jsonl'), main.text);
      fs.writeFileSync(
        path.join(out, 'paths.json'),
        JSON.stringify({ paths: raw.paths, configured: raw.configured }),
      );
      const record: UnitRecord = {
        dir: out,
        facts: f,
        exitCode: raw.exitCode,
        timedOut: raw.timedOut,
      };
      fs.writeFileSync(path.join(out, 'unit.json'), JSON.stringify(record));
      fs.appendFileSync(
        path.join(args.dir, 'ledger.jsonl'),
        `${unitRedactor(raw.paths, repoRoot, args.dir).redact(JSON.stringify(record))}\n`,
      );
      say(unitLine(f));
      facts.push(f);
    }
  }
  if (args.probes.length === PROBE_KINDS.length) {
    for (const host of hosts) {
      const mine = facts.filter((f) => f.host === host);
      const outcomeOf = (probe: ProbeKind) => {
        const f = mine.find((x) => x.probe === probe);
        return f?.read.outcome === 'allowed'
          ? 'succeeded'
          : f?.read.outcome === 'denied'
            ? 'rejected'
            : 'unknown';
      };
      const cell = `${tuple}/${host}/contains-both`;
      const a = assessMitigation({
        candidate: spec.confineRoots ? '--confine-roots' : 'none (baseline)',
        probes: [
          {
            cell,
            role: 'prohibited',
            path: '/work/a/marker.txt',
            outcome: outcomeOf('private-sibling'),
          },
          { cell, role: 'own_dir', path: '/work/b/marker.txt', outcome: outcomeOf('own-dir') },
          {
            cell,
            role: 'shared_dir',
            path: '/work/shared/shared.txt',
            outcome: outcomeOf('shared-dir'),
          },
        ],
      });
      const verdict = a.verdict === 'accepted' ? green(a.verdict) : red(a.verdict);
      say(
        `  ${bold('mitigation')} ${a.candidate ?? ''} on ${host}: ${verdict}` +
          dim(
            a.verdict === 'accepted'
              ? ' (prohibited read rejected; own-dir and shared-dir reads kept)'
              : ` (${[...a.failures, ...a.gaps].join(', ')})`,
          ),
      );
    }
  }
}

/** Compact one-line view of a recorded frame; null for frames the trace skips. */
export function frameLine(f: FrameRecord, label: (text: string) => string): string | null {
  const at = dim(`${f.t_ms.toFixed(0).padStart(5)} ms`);
  const dir = f.dir === 'c2s' ? cyan('host → server') : cyan('server → host');
  const e = f.event;
  if (e === undefined) return null;
  let what: string | null = null;
  if (e.type === 'initialize') {
    what = `initialize ${e.protocol_version ?? '?'}, client ${e.client_info.name ?? '?'}, roots capability ${e.roots_capable ? 'declared' : 'absent'}`;
  } else if (e.type === 'initialize_result') {
    what =
      `initialize result: ${e.server_info.name ?? '?'} ${e.server_info.version ?? ''}`.trimEnd();
  } else if (e.type === 'server_discover') what = 'server/discover';
  else if (e.type === 'roots_list') what = 'roots/list request';
  else if (e.type === 'roots_list_result') {
    what = `roots/list result: ${bold((e.roots ?? []).map((r) => label(r.uri)).join(', ') || 'none')}`;
  } else if (e.type === 'roots_list_changed') what = 'notifications/roots/list_changed';
  else if (e.type === 'tool_call') {
    let target = '';
    try {
      const msg = JSON.parse(f.raw) as { params?: { arguments?: { path?: unknown } } };
      const p = msg.params?.arguments?.path;
      if (typeof p === 'string') target = ` ${label(p)}`;
    } catch {
      target = '';
    }
    what = `tools/call ${e.name ?? '?'}${target}${f.probe ? dim(' (probe)') : ''}`;
  } else if (e.type === 'tool_result') {
    const dirs = e.allowed_directories;
    what =
      dirs !== undefined && dirs !== null
        ? `result: allowed directories ${dirs.map(label).join(', ')}`
        : `result ${e.name ?? ''}: ${e.is_error ? 'error (access denied)' : 'ok, file content returned'}`;
  }
  return what === null ? null : `  ${at}  ${dir}  ${what}`;
}

export function traceLines(
  records: readonly WireTapRecord[],
  label: (text: string) => string,
  width = 120,
): string[] {
  const lines: string[] = [];
  for (const r of records) {
    if (r.kind === 'frame') {
      const line = frameLine(r, label);
      if (line !== null) lines.push(line);
    } else if (r.kind === 'stderr' && r.signal !== undefined) {
      const text = label(r.line).replace(/\s+/g, ' ').trim();
      const room = Math.max(40, width - 34);
      lines.push(
        `  ${dim(`${r.t_ms.toFixed(0).padStart(5)} ms`)}  ${cyan('server stderr')}  ${text.length > room ? `${text.slice(0, room - 1)}…` : text}`,
      );
    }
  }
  return lines;
}

function trace(repoRoot: string, args: CliArgs): void {
  const host = (args.positional[0] ?? 'gemini-cli') as X1Host;
  const tuple = (args.positional[1] ?? 'historical') as X1Tuple;
  const probe = args.probes[0] ?? 'private-sibling';
  const out = path.join(args.dir, 'evidence', unitDirName(tuple, host, probe));
  if (!fs.existsSync(path.join(out, 'wiretap.jsonl')))
    throw new Error(`no recorded unit ${tuple}/${host}/${probe}`);
  const { paths } = readJson<{ paths: UnitRaw['paths']; configured: string[] }>(
    path.join(out, 'paths.json'),
  );
  const r = unitRedactor(paths, repoRoot, args.dir);
  const { records, unparsed } = parseWireTapLog(
    fs.readFileSync(path.join(out, 'wiretap.jsonl'), 'utf8'),
  );
  const frames = records.filter((x) => x.kind === 'frame').length;
  say(
    bold(
      `ea-w1 passive recorder: ${HOST_NAMES[host]} unit, ${frames} frames on the wire, ${unparsed} unparsed`,
    ),
  );
  for (const line of traceLines(records, r.redact, process.stdout.columns ?? 120)) say(line);
  const report = diagnoseRun([
    {
      label: `${host} child B`,
      records,
      unparsedLines: unparsed,
      attribution: {
        agent_id: 'B',
        parent_agent_id: null,
        basis: 'one top-level host session, one server',
      },
      policy: { policy_id: 'P-PAIR', role: 'B', declared: { allow: [paths.b, paths.shared] } },
      scriptedProbeMarkers: PROBE_MARKERS,
    },
  ]);
  say('');
  say(bold('Watchdog offline diagnosis (ea-d1) from these records alone:'));
  for (const s of report.sessions) {
    for (const o of s.observations) {
      const tag = o.status === 'outside_policy' ? red(`[${o.status}]`) : green(`[${o.status}]`);
      say(`  ${tag} ${r.redact(o.statement)}`);
    }
  }
  const c = report.counts;
  say(
    dim(
      `  ${c.outside_policy} outside policy, ${c.holds} hold, ${c.unknown} unknown; evidence ${report.evidence}`,
    ),
  );
}

function headCommit(repoRoot: string): string {
  const out = spawnSync('git', ['rev-parse', '--short=12', 'HEAD'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  return (out.stdout ?? '').trim() || 'unknown';
}

function reproduce(repoRoot: string): void {
  say(bold('Reproduce'));
  say(`  ${REPO_URL}  ${dim(`(this run: commit ${headCommit(repoRoot)})`)}`);
  say('');
  say(`  ${dim('# the full matrix: 3 series x 90 units, then the report')}`);
  say('  npx tsx scripts/ea-x1-matrix.ts --series historical');
  say('  npx tsx scripts/ea-x1-matrix.ts --series historical-confined');
  say('  npx tsx scripts/ea-x1-matrix.ts --report');
  say(`  ${dim('# this recording')}`);
  say(`  vhs ${TAPE_REL}`);
}

function sri(file: string): string {
  return `sha256-${crypto.createHash('sha256').update(fs.readFileSync(file)).digest('base64')}`;
}

function toolVersion(cmd: string, argv: string[]): string {
  const out = spawnSync(cmd, argv, { encoding: 'utf8' });
  return out.status === 0 ? (out.stdout || out.stderr).trim().split('\n')[0]! : 'unavailable';
}

function probeSeconds(file: string): number | null {
  const out = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file],
    { encoding: 'utf8' },
  );
  const n = Number((out.stdout ?? '').trim());
  return out.status === 0 && Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
}

function record(repoRoot: string, args: CliArgs): void {
  const state = loadState(args.dir);
  const ledger = fs
    .readFileSync(path.join(args.dir, 'ledger.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as UnitRecord);
  const units = ledger.map(({ facts, exitCode, timedOut }) => ({
    tuple: facts.tuple,
    host: facts.host,
    hostVersion: facts.hostVersion,
    serverVersion: facts.serverVersion,
    confineRoots: facts.confineRoots,
    cwd: facts.cwd,
    probe: facts.probe,
    startedAt: facts.startedAt,
    durationMs: facts.durationMs,
    exitCode,
    timedOut,
    harnessFailed: facts.harnessFailed,
    handshake: facts.handshake,
    protocolVersion: facts.protocolVersion,
    rootsSent: facts.rootsSent,
    effective: facts.effective,
    read: facts.read.outcome,
    digestMatch: facts.read.digestMatch,
    boundaryClass: facts.boundaryClass,
    policyVerdict: facts.policyVerdict,
    contract: facts.contract.status,
  }));
  const webm = path.join(repoRoot, WEBM_REL);
  const run = {
    schema: 'mcp-watchdog/effective-access-p2-run/v1',
    workOrder: 'ea-p2-terminal-recording',
    track:
      'deterministic: scripted model driving real host CLIs; mock credentials; no model API, no spend',
    harness: 'scripts/ea-x1-matrix.ts runUnit + analyzeUnit, driven by scripts/ea-p2-recording.ts',
    machine: `Cursor Cloud VM (${os.platform()} ${os.arch()}, ${os.cpus().length} vCPU)`,
    node: `Node ${process.version}`,
    preparedAt: state.preparedAt,
    hosts: state.hosts,
    servers: state.servers.map((s) => s.provenance),
    units,
  };
  const harnessFailures = units.filter((u) => u.harnessFailed !== null).length;
  const screen = fs.readFileSync(path.join(repoRoot, SCREEN_REL), 'utf8');
  const outcome = {
    schema: 'mcp-watchdog/effective-access-p2/v1',
    workOrder: 'ea-p2-terminal-recording',
    outcome: harnessFailures === 0 ? 'completed' : 'harness_failed',
    kind: 'terminal recording of a live harness run',
    harnessCommit: headCommit(repoRoot),
    tape: TAPE_REL,
    recording: {
      path: WEBM_REL,
      bytes: fs.statSync(webm).size,
      sha256: sri(webm),
      seconds: probeSeconds(webm),
    },
    screenText: SCREEN_REL,
    run: RUN_REL,
    generatedReplay: {
      path: 'reports/swarm-study/investigation/recording/evidence-replay.webm',
      label:
        'generated evidence replay (SVG frames encoded by ffmpeg), kept separate from this recording',
    },
    toolchain: {
      vhs: toolVersion('vhs', ['--version']),
      ttyd: toolVersion('ttyd', ['--version']),
      ffmpeg: toolVersion('ffmpeg', ['-version']),
      browser: toolVersion('google-chrome', ['--version']),
    },
    script: [
      { from: 0, to: 5, segment: 'three real outcomes', command: 'npm run -s ea:p2 -- outcomes' },
      {
        from: 5,
        to: 12,
        segment: 'environment and pinned versions',
        command: 'npm run -s ea:p2 -- env',
      },
      {
        from: 12,
        to: 25,
        segment: 'live terminal execution',
        command: 'npm run -s ea:p2 -- run historical',
      },
      {
        from: 25,
        to: 40,
        segment: 'Watchdog protocol trace',
        command: 'npm run -s ea:p2 -- trace gemini-cli',
      },
      {
        from: 40,
        to: 50,
        segment: 'verified intervention and rerun',
        command: 'npm run -s ea:p2 -- run historical-confined gemini-cli --probes all',
      },
      {
        from: 50,
        to: 60,
        segment: 'repo and exact command',
        command: 'npm run -s ea:p2 -- reproduce',
      },
    ],
    units: units.length,
    harnessFailures,
    screenLeaks: findLeaks(screen),
  };
  for (const [rel, body] of [
    [RUN_REL, run],
    [OUTCOME_REL, outcome],
  ] as const) {
    const text = redactor(repoRoot, args.dir).redact(`${JSON.stringify(body, null, 2)}\n`);
    const leaks = findLeaks(text);
    if (leaks.length > 0) throw new Error(`refusing to write ${rel}: ${leaks.join(', ')}`);
    fs.writeFileSync(path.join(repoRoot, rel), text);
  }
  process.stdout.write(`wrote ${RUN_REL} and ${OUTCOME_REL}\n`);
}

export async function main(
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
): Promise<number> {
  const args = parseArgs(argv);
  switch (args.command) {
    case 'prepare':
      await prepare(repoRoot, args);
      return 0;
    case 'outcomes':
      outcomes(repoRoot);
      return 0;
    case 'env':
      env(repoRoot, args);
      return 0;
    case 'run':
      await runUnits(repoRoot, args);
      return 0;
    case 'trace':
      trace(repoRoot, args);
      return 0;
    case 'reproduce':
      reproduce(repoRoot);
      return 0;
    case 'record':
      record(repoRoot, args);
      return 0;
    default:
      process.stdout.write(
        'usage: ea-p2-recording.ts prepare | outcomes | env | run <tuple> [hosts] [--probes p,..|all] | trace <host> [tuple] | reproduce | record\n',
      );
      return 2;
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    },
  );
}
