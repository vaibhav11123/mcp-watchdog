import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { COMMANDS } from '../../../src/cli/commands';
import type { CliIo } from '../../../src/cli/commands/types';
import { parseAnswer, parseApproveValue, describeServer } from '../../../src/cli/consent';
import {
  CLI_SCHEMA,
  EXIT,
  LIMITS,
  OUTCOME_EXIT,
  capFindings,
  document,
  finding,
  resolvePointer,
  type CliDocument,
  type CliFinding,
} from '../../../src/cli/contract';
import { emitJson } from '../../../src/cli/emitJson';
import { invocationPrefix } from '../../../src/cli/invocation';
import { runCli } from '../../../src/cli/main';
import { renderText } from '../../../src/cli/output';

const fixtures = path.join(process.cwd(), 'mcp-watchdog-test', 'fixtures');
const echo = path.join(fixtures, 'echo-server.js');
const flaky = path.join(fixtures, 'flaky-once-server.js');
const SECRET_ARG = 'argsecret-0123456789abcdef';
const SECRET_ENV = 'envsecret-value-do-not-print';
const SECRET_HEADER = 'headersecret-0123456789';

/** Keys each command printed before the v1 envelope; they must stay. */
const LEGACY_KEYS = {
  doctor: [
    'ok',
    'scaffold',
    'command',
    'host',
    'cwd',
    'sources',
    'serverCount',
    'failedCount',
    'hostConnection',
    'dualTruth',
    'servers',
    'next',
  ],
  fixPlan: [
    'ok',
    'status',
    'command',
    'host',
    'cwd',
    'hostConnection',
    'dualTruth',
    'plan',
    'confirmCommand',
    'servers',
  ],
  fixApply: [
    'ok',
    'command',
    'host',
    'cwd',
    'hostConnection',
    'dualTruth',
    'backupPath',
    'plan',
    'results',
    'verified',
  ],
  restore: ['ok', 'command', 'from', 'to', 'dualTruth', 'hostConnection', 'next'],
  restoreRefused: ['ok', 'command', 'reason', 'dualTruth', 'hostConnection', 'next'],
} as const;

const SERVER_KEYS = ['name', 'state', 'hostConnection'];
const ENVELOPE_KEYS = [
  'schema',
  'command',
  'ok',
  'outcome',
  'exitCode',
  'summary',
  'checked',
  'findings',
  'approval',
  'nextAction',
  'verification',
  'generator',
  'generatedAt',
];

let tmp: string;
let out: string;
let err: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-cli-contract-'));
  out = '';
  err = '';
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function io(extra: Partial<CliIo> = {}): Partial<CliIo> {
  return {
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    stdoutIsTTY: false,
    stdinIsTTY: false,
    ask: async () => {
      throw new Error('no terminal in this test');
    },
    env: { PATH: process.env.PATH, MCP_WATCHDOG_INVOCATION: 'mcp-watchdog' },
    home: tmp,
    processCwd: tmp,
    ...extra,
  };
}

function writeConfig(servers: Record<string, unknown>): void {
  fs.writeFileSync(path.join(tmp, '.mcp.json'), JSON.stringify({ mcpServers: servers }));
}

const marker = (name: string) => path.join(tmp, `${name}.started`);

/** A healthy echo server that leaves a marker file when it is started. */
function echoWithMarker(name: string) {
  return {
    command: process.execPath,
    args: [
      '-e',
      `require('fs').writeFileSync(${JSON.stringify(marker(name))}, '1'); require(${JSON.stringify(echo)})`,
      '--',
      '--token',
      SECRET_ARG,
    ],
    env: { API_KEY: SECRET_ENV },
  };
}

const broken = { command: process.execPath, args: ['-e', 'process.exit(3)'] };

async function run(argv: string[], extra: Partial<CliIo> = {}) {
  out = '';
  err = '';
  const code = await runCli([...argv, '--cwd', tmp], io(extra));
  return { code, doc: out.trim() ? (JSON.parse(out.trim()) as CliDocument) : null };
}

/** Every v1 invariant an agent may rely on. */
function expectContract(doc: CliDocument, code: number): void {
  for (const key of ENVELOPE_KEYS) expect(doc, key).toHaveProperty(key);
  expect(doc.schema).toBe(CLI_SCHEMA);
  expect(doc.exitCode).toBe(code);
  expect(doc.ok).toBe(code === 0);
  expect(OUTCOME_EXIT[doc.outcome]).toBe(code);
  expect(doc.findings.length).toBeLessThanOrEqual(LIMITS.findings);
  for (const f of doc.findings) {
    expect(f.evidence.length, f.id).toBeGreaterThan(0);
    for (const ptr of f.evidence) expect(resolvePointer(doc, ptr), `${f.id} ${ptr}`).toBeDefined();
    if (f.basis === 'unknown') {
      expect(f.severity).toBe('unknown');
      expect(f.indeterminate, f.id).toBeTruthy();
      expect(f.confidence).toBeUndefined();
    } else {
      expect(f.confidence, f.id).toBeTruthy();
      expect(f.indeterminate).toBeUndefined();
    }
    expect(f.statement.length).toBeLessThanOrEqual(LIMITS.statementChars);
  }
  if (doc.approval.required) expect(doc.approval.command).toBeTruthy();
  const text = JSON.stringify(doc);
  for (const secret of [SECRET_ARG, SECRET_ENV, SECRET_HEADER]) expect(text).not.toContain(secret);
}

describe('consent: starting servers needs approval', () => {
  it('without approval lists the servers, starts nothing and exits 4', async () => {
    writeConfig({
      a: echoWithMarker('a'),
      remote: {
        type: 'http',
        url: 'https://mcp.example.invalid/mcp?key=querysecret',
        headers: { Authorization: `Bearer ${SECRET_HEADER}` },
      },
    });
    const { code, doc } = await run(['doctor']);
    expect(code).toBe(EXIT.approvalRequired);
    expectContract(doc!, code);
    expect(fs.existsSync(marker('a'))).toBe(false);
    expect(doc).toMatchObject({
      outcome: 'approval_required',
      servers: [],
      serverCount: 2,
      dualTruth: { watchdog: 'unknown', host: 'unknown' },
      approval: { required: true, action: 'start_servers' },
    });
    expect(doc!.approval.items!.map((i) => i.name)).toEqual(['a', 'remote']);
    const [stdio, remote] = doc!.approval.items!;
    expect(stdio!.command).toContain('[redacted]');
    expect(stdio!.envNames).toEqual(['API_KEY']);
    expect(stdio!.detail.endsWith(' (env API_KEY)')).toBe(true);
    expect(remote).toEqual({
      name: 'remote',
      detail: 'connect (http) to https://mcp.example.invalid/mcp with headers Authorization',
      url: 'https://mcp.example.invalid/mcp',
      headerNames: ['Authorization'],
    });
    expect(doc!.nextAction).toMatchObject({ requiresApproval: true });
    expect(doc!.nextAction!.command).toContain('doctor --approve a,remote');
    expect(JSON.stringify(doc)).not.toContain('querysecret');
  });

  it('--approve starts only the named servers; the rest stay unknown, never healthy', async () => {
    writeConfig({ a: echoWithMarker('a'), b: echoWithMarker('b') });
    const { code, doc } = await run(['doctor', '--approve', 'a']);
    expect(code).toBe(EXIT.ok);
    expectContract(doc!, code);
    expect(fs.existsSync(marker('a'))).toBe(true);
    expect(fs.existsSync(marker('b'))).toBe(false);
    expect(doc!.dualTruth).toMatchObject({ watchdog: 'partial', host: 'unknown' });
    const b = doc!.findings.find((f) => f.subject === 'b')!;
    expect(b).toMatchObject({ severity: 'unknown', indeterminate: 'not_approved' });
    expect(doc!.nextAction).toMatchObject({ requiresApproval: true });
  }, 30_000);

  it('MCP_WATCHDOG_APPROVE approves like the flag', async () => {
    writeConfig({ a: echoWithMarker('a') });
    const { code } = await run(['status'], {
      env: { PATH: process.env.PATH, MCP_WATCHDOG_APPROVE: 'all' },
    });
    expect(code).toBe(EXIT.ok);
    expect(fs.existsSync(marker('a'))).toBe(true);
  }, 30_000);

  it('naming a server that is not configured is a usage error, and nothing starts', async () => {
    writeConfig({ a: echoWithMarker('a') });
    const { code, doc } = await run(['doctor', '--approve', 'a,nope']);
    expect(code).toBe(EXIT.usage);
    expectContract(doc!, code);
    expect(doc!.summary).toContain('nope');
    expect(doc!.nextAction!.command).toBe('mcp-watchdog doctor --help');
    expect(fs.existsSync(marker('a'))).toBe(false);
  });

  it('on a terminal asks first; declining starts nothing', async () => {
    writeConfig({ a: echoWithMarker('a') });
    const questions: string[] = [];
    const tty = {
      stdoutIsTTY: true,
      stdinIsTTY: true,
      ask: async (q: string) => {
        questions.push(q);
        return 'none';
      },
    };
    const code = await runCli(['doctor', '--cwd', tmp], io(tty));
    expect(code).toBe(EXIT.approvalRequired);
    expect(questions[0]).toContain('a  start: ');
    expect(questions[0]).not.toContain(SECRET_ARG);
    expect(fs.existsSync(marker('a'))).toBe(false);
    expect(out).toContain('No server approved');
    expect(out).toMatch(/^Approval {3}/m);
  });

  it('on a terminal, answering with a number approves that server', async () => {
    writeConfig({ a: echoWithMarker('a'), b: echoWithMarker('b') });
    const code = await runCli(
      ['doctor', '--cwd', tmp],
      io({ stdoutIsTTY: true, stdinIsTTY: true, ask: async () => '2' }),
    );
    expect(code).toBe(EXIT.ok);
    expect(fs.existsSync(marker('a'))).toBe(false);
    expect(fs.existsSync(marker('b'))).toBe(true);
    expect(out).toMatch(/OK +b +Watchdog's own connection to b succeeded/);
    expect(out).toMatch(/UNKNOWN +a +a was not checked/);
  }, 30_000);

  it('--json on a terminal never prompts', async () => {
    writeConfig({ a: echoWithMarker('a') });
    const { code } = await run(['doctor', '--json'], { stdoutIsTTY: true, stdinIsTTY: true });
    expect(code).toBe(EXIT.approvalRequired);
  });
});

describe('doctor and fix keep their pre-v1 keys', () => {
  it('doctor: legacy keys, per-server keys, dual truth and an unknown host session', async () => {
    writeConfig({ a: echoWithMarker('a'), broken });
    const { code, doc } = await run(['doctor', '--approve', 'all']);
    expect(code).toBe(EXIT.failing);
    expectContract(doc!, code);
    for (const key of LEGACY_KEYS.doctor) expect(doc, key).toHaveProperty(key);
    for (const s of doc!.servers as Array<Record<string, unknown>>) {
      for (const key of SERVER_KEYS) expect(s).toHaveProperty(key);
    }
    expect(doc).toMatchObject({
      command: 'doctor',
      failedCount: 1,
      hostConnection: 'unknown',
      dualTruth: { watchdog: 'failed', host: 'unknown' },
      next: 'mcp-watchdog fix --approve broken',
    });
    const host = doc!.findings.find((f) => f.id === 'host-session')!;
    expect(host).toMatchObject({ basis: 'unknown', severity: 'unknown' });
    expect(doc!.findings.find((f) => f.id === 'probe:broken')).toMatchObject({
      severity: 'fail',
      basis: 'observed',
    });
    expect(doc!.findings.find((f) => f.id === 'cause:broken')).toMatchObject({
      basis: 'inferred',
    });
  }, 30_000);

  it('fix without --yes: plan, confirmation_required, exit 4', async () => {
    writeConfig({ broken });
    const { code, doc } = await run(['fix', '--approve', 'broken']);
    expect(code).toBe(EXIT.approvalRequired);
    expectContract(doc!, code);
    for (const key of LEGACY_KEYS.fixPlan) expect(doc, key).toHaveProperty(key);
    expect(doc).toMatchObject({
      status: 'confirmation_required',
      confirmCommand: 'mcp-watchdog fix --approve broken --yes',
      approval: { required: true, action: 'apply_fix' },
    });
  }, 30_000);

  it('fix --yes: applies, verifies with a re-probe, reports resolved', async () => {
    const counter = path.join(tmp, 'counter');
    writeConfig({
      flaky: {
        command: process.execPath,
        args: [flaky],
        env: { MCP_WATCHDOG_FLAKY_COUNTER: counter },
      },
    });
    const { code, doc } = await run(['fix', '--approve', 'flaky', '--yes']);
    expect(code).toBe(EXIT.ok);
    expectContract(doc!, code);
    for (const key of LEGACY_KEYS.fixApply) expect(doc, key).toHaveProperty(key);
    expect(doc).toMatchObject({
      verified: 'resolved',
      verification: { outcome: 'resolved' },
      dualTruth: { watchdog: 'healthy', host: 'unknown' },
    });
    expect(doc!.findings.find((f) => f.id === 'host-session')).toMatchObject({ basis: 'unknown' });
  }, 40_000);

  it('restore keeps its keys for success and refusal', async () => {
    const backups = path.join(tmp, '.mcp-watchdog', 'backups');
    fs.mkdirSync(backups, { recursive: true });
    fs.writeFileSync(path.join(backups, 'b.json'), '{"mcpServers":{}}');
    let r = await run(['restore', '--from', '.mcp-watchdog/backups/b.json']);
    expect(r.code).toBe(EXIT.ok);
    expectContract(r.doc!, r.code);
    for (const key of LEGACY_KEYS.restore) expect(r.doc, key).toHaveProperty(key);
    r = await run(['restore', '--from', '../outside.json']);
    expect(r.code).toBe(EXIT.failing);
    expectContract(r.doc!, r.code);
    for (const key of LEGACY_KEYS.restoreRefused) expect(r.doc, key).toHaveProperty(key);
    r = await run(['restore']);
    expect(r.code).toBe(EXIT.usage);
    expect(r.doc!.nextAction!.command).toBe(
      'mcp-watchdog restore --from .mcp-watchdog/backups/<file>',
    );
  });
});

describe('exit codes and errors', () => {
  it('no config is a failing finding (1), not a usage error', async () => {
    const { code, doc } = await run(['doctor']);
    expect(code).toBe(EXIT.failing);
    expectContract(doc!, code);
    expect(doc!.nextAction!.command).toContain('--cwd');
  });

  it('unknown command, unknown option and a missing value are usage errors (2) with a next command', async () => {
    let r = await run(['doctr']);
    expect(r.code).toBe(EXIT.usage);
    expectContract(r.doc!, r.code);
    expect(r.doc!.summary).toContain('did you mean doctor');
    expect(r.doc!.nextAction!.command).toBe('mcp-watchdog doctor');
    r = await run(['doctor', '--frobnicate']);
    expect(r.code).toBe(EXIT.usage);
    expect(r.doc!.nextAction!.command).toBe('mcp-watchdog doctor --help');
    r = await run(['doctor', '--host']);
    expect(r.code).toBe(EXIT.usage);
    r = await run(['doctor', '--host', 'vim']);
    expect(r.code).toBe(EXIT.usage);
    r = await run(['lab', 'reproduce', 'nope']);
    expect(r.code).toBe(EXIT.usage);
  });

  it('text-mode errors go to stderr, results to stdout', async () => {
    await runCli(['doctr', '--text', '--cwd', tmp], io());
    expect(out).toBe('');
    expect(err).toContain('unknown command doctr');
    expect(err).toContain('$ mcp-watchdog doctor');
  });

  it('lab reproduce resolves without running anything', async () => {
    const { code, doc } = await run(['lab', 'reproduce', 'harness']);
    expect(code).toBe(EXIT.ok);
    expectContract(doc!, code);
    expect(doc).toMatchObject({ command: 'lab reproduce', executes: false });
  });
});

describe('help and version', () => {
  it('--version prints the version; --version --json prints a v1 document', async () => {
    expect(await runCli(['--version'], io())).toBe(0);
    expect(out).toMatch(/^\d+\.\d+\.\d+\S*\n$/);
    const { code, doc } = await run(['--version', '--json']);
    expect(code).toBe(0);
    expectContract(doc!, code);
    expect(doc!.command).toBe('version');
  });

  it('top-level help lists every visible command and the exit codes', async () => {
    expect(await runCli(['--help'], io())).toBe(0);
    for (const c of COMMANDS.filter((c) => !c.hidden)) expect(out).toContain(`  ${c.name} `);
    expect(out).toContain('4  approval needed');
    expect(out).not.toContain('$0');
  });

  it('each command has its own help, by --help or `help <command>`', async () => {
    for (const c of COMMANDS) {
      out = '';
      expect(await runCli([c.name, '--help'], io())).toBe(0);
      expect(out, c.name).toContain(`mcp-watchdog ${c.name}`);
      expect(out).not.toContain('$0');
    }
    out = '';
    await runCli(['help', 'fix'], io());
    expect(out).toContain('mcp-watchdog fix');
  });
});

describe('command registry', () => {
  it('has unique names, a summary and usage for every command', () => {
    const names = COMMANDS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
    for (const c of COMMANDS) {
      expect(c.summary.length).toBeGreaterThan(0);
      expect(c.usage.length).toBeGreaterThan(0);
    }
    expect(names).toEqual(
      expect.arrayContaining([
        'doctor',
        'status',
        'fix',
        'restore',
        'guard',
        'rate',
        'record',
        'investigate',
        'report',
        'lab',
        'demo',
      ]),
    );
  });
});

describe('contract helpers', () => {
  const f = (severity: 'fail' | 'pass' | 'unknown', i: number): CliFinding =>
    severity === 'unknown'
      ? finding({
          id: `u${i}`,
          subject: 's',
          severity,
          statement: 'x',
          basis: 'unknown',
          evidence: ['/'],
          source: 'not_observed',
          indeterminate: 'r',
        })
      : finding({
          id: `${severity}${i}`,
          subject: 's',
          severity,
          statement: 'x',
          basis: 'observed',
          evidence: ['/'],
          source: 'watchdog_probe',
        });

  it('a size cap drops passes before failures and unknowns, keeping order', () => {
    const all = [f('pass', 0), f('fail', 1), f('pass', 2), f('unknown', 3)];
    expect(capFindings(all, 2).map((x) => x.id)).toEqual(['fail1', 'u3']);
  });

  it('caps findings and long statements in a document', () => {
    const many = Array.from({ length: LIMITS.findings + 5 }, (_, i) => f('pass', i));
    const doc = document({
      command: 'x',
      outcome: 'ok',
      summary: 's',
      checked: 'c',
      findings: many,
      version: '0',
      now: new Date(0),
    });
    expect(doc.findings).toHaveLength(LIMITS.findings);
    expect(doc.findingsOmitted).toBe(5);
    expect(
      finding({ ...f('pass', 0), statement: 'y'.repeat(1000), evidence: ['/'] }).statement.length,
    ).toBe(LIMITS.statementChars);
  });

  it('an unknown finding without a reason is a programming error', () => {
    expect(() =>
      finding({
        id: 'x',
        subject: 's',
        severity: 'unknown',
        statement: 's',
        basis: 'unknown',
        evidence: [],
        source: 'not_observed',
      }),
    ).toThrow(/needs a reason/);
  });

  it('a spilled document keeps its envelope and its failing findings', () => {
    const findings = [...Array.from({ length: 40 }, (_, i) => f('pass', i)), f('fail', 99)].map(
      (x) => ({ ...x, statement: 'z'.repeat(250) }),
    );
    const doc = document({
      command: 'doctor',
      outcome: 'failing',
      summary: 's',
      checked: 'c',
      findings,
      version: '0',
      now: new Date(0),
    });
    let printed = '';
    emitJson(doc, { cwd: tmp, budgetBytes: 2048, write: (t) => (printed += t) });
    const stub = JSON.parse(printed);
    expect(stub).toMatchObject({
      spilled: true,
      schema: CLI_SCHEMA,
      outcome: 'failing',
      exitCode: 1,
    });
    expect(stub.findings.map((x: CliFinding) => x.id)).toContain('fail99');
    expect(stub.findingsOmitted).toBeGreaterThan(0);
    expect(Buffer.byteLength(printed)).toBeLessThanOrEqual(2048 + 1);
    expect(JSON.parse(fs.readFileSync(stub.path, 'utf8')).findings).toHaveLength(41);
  });

  it('text output says what was checked and marks inferred and unknown findings', () => {
    const doc = document({
      command: 'doctor',
      outcome: 'failing',
      summary: 'One failed.',
      checked: 'Two servers.',
      findings: [
        f('fail', 1),
        finding({
          id: 'c',
          subject: 's',
          severity: 'info',
          statement: 'Likely cause: x',
          basis: 'inferred',
          evidence: ['/'],
          source: 'watchdog_probe',
          confidence: 'medium',
        }),
        f('unknown', 2),
      ],
      nextAction: { description: 'Do this.', command: 'mcp-watchdog fix', requiresApproval: false },
      version: '0',
      now: new Date(0),
    });
    const text = renderText(doc);
    expect(text.split('\n')[0]).toBe('One failed.');
    expect(text).toContain('Checked    Two servers.');
    expect(text).toContain('Likely cause: x (inferred)');
    expect(text).toContain('why unknown: r');
    expect(text).toContain('$ mcp-watchdog fix');
  });

  it('approval answers and values', () => {
    expect(parseApproveValue('all')).toEqual({ kind: 'all' });
    expect(parseApproveValue('a, b')).toEqual({ kind: 'names', names: ['a', 'b'] });
    expect(parseApproveValue('none')).toEqual({ kind: 'none' });
    expect(parseAnswer('', ['a', 'b'])).toEqual([]);
    expect(parseAnswer('y', ['a', 'b'])).toEqual(['a', 'b']);
    expect(parseAnswer('2,a', ['a', 'b'])).toEqual(['a', 'b']);
    expect(parseAnswer('zzz', ['a', 'b'])).toBeNull();
  });

  it('describes a server without env values, secret arguments or URL queries', () => {
    const d = describeServer('s', {
      type: 'stdio',
      command: 'npx',
      args: ['-y', 'pkg', `--api-key=${SECRET_ARG}`, SECRET_ENV],
      env: { TOKEN: SECRET_ENV },
    }).detail;
    expect(d).not.toContain(SECRET_ARG);
    expect(d).not.toContain(SECRET_ENV);
    expect(d).toContain('env TOKEN');
  });

  it('clips a long command or URL but always shows every env and header name', () => {
    const stdio = describeServer('s', {
      type: 'stdio',
      command: `/${'very-long-directory/'.repeat(50)}node`,
      args: ['-e', 'x'.repeat(500), `--token=${SECRET_ARG}`],
      env: { API_KEY: SECRET_ENV, SECOND_NAME: SECRET_ENV, THIRD_NAME: SECRET_ENV },
    });
    expect(stdio.command!.length).toBeLessThanOrEqual(LIMITS.statementChars);
    expect(stdio.envNames).toEqual(['API_KEY', 'SECOND_NAME', 'THIRD_NAME']);
    expect(stdio.detail).toBe(`start: ${stdio.command} (env API_KEY, SECOND_NAME, THIRD_NAME)`);
    expect(JSON.stringify(stdio)).not.toContain(SECRET_ENV);
    expect(JSON.stringify(stdio)).not.toContain(SECRET_ARG);

    const remote = describeServer('r', {
      type: 'http',
      url: `https://mcp.example.invalid/${'p/'.repeat(500)}mcp?key=${SECRET_ARG}`,
      headers: { Authorization: `Bearer ${SECRET_ENV}`, 'X-Api-Key': SECRET_ENV },
    });
    expect(remote.url!.length).toBeLessThanOrEqual(LIMITS.statementChars);
    expect(remote.headerNames).toEqual(['Authorization', 'X-Api-Key']);
    expect(remote.detail.endsWith(' with headers Authorization, X-Api-Key')).toBe(true);
    expect(JSON.stringify(remote)).not.toContain(SECRET_ENV);
    expect(JSON.stringify(remote)).not.toContain(SECRET_ARG);
  });

  it('next commands use the way Watchdog was started', () => {
    expect(
      invocationPrefix('/x/_npx/abc/node_modules/mcp-watchdog/bin/mcp-watchdog.mjs', '/w', {}),
    ).toBe('npx mcp-watchdog');
    expect(
      invocationPrefix('/usr/lib/node_modules/mcp-watchdog/bin/mcp-watchdog.mjs', '/w', {}),
    ).toBe('mcp-watchdog');
    expect(invocationPrefix('/repo/bin/mcp-watchdog.mjs', '/repo', {})).toBe(
      'node bin/mcp-watchdog.mjs',
    );
    expect(invocationPrefix('/repo/bin/mcp-watchdog.mjs', '/elsewhere', {})).toBe(
      'node /repo/bin/mcp-watchdog.mjs',
    );
    expect(invocationPrefix('/repo/x.mjs', '/w', { MCP_WATCHDOG_INVOCATION: 'wd' })).toBe('wd');
  });
});
