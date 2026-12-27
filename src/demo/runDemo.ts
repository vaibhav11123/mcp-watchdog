import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runDoctor } from '../cli/commands/doctor';
import { fixCommand } from '../cli/commands/fix';
import type { CliIo, CommandContext, CommandResult } from '../cli/commands/types';
import {
  document,
  finding,
  resolvePointer,
  type CliDocument,
  type CliFinding,
} from '../cli/contract';
import { commandLine } from '../cli/invocation';
import { probeFindings, type ServerReport } from '../cli/serverCheck';
import {
  cleanupSandbox,
  cleanupSandboxSync,
  createSandbox,
  sweepStaleSandboxes,
  type CleanupReport,
  type DemoSandbox,
} from './sandbox';
import { SYNTHETIC_API_KEY_NAME } from './syntheticServer';

export const DEMO_SERVERS = {
  healthy: 'demo-notes',
  missingKey: 'demo-weather',
} as const;

export type DemoStage = 'sandbox' | 'doctor' | 'fix' | 'cleanup';

export interface DemoOptions {
  readonly version: string;
  /** Prefix for the commands the result shows (`mcp-watchdog`, `npx mcp-watchdog`, …). */
  readonly invocation: string;
  readonly now?: () => Date;
  /** Where the temporary directory goes (default: the OS temp dir). */
  readonly tmpRoot?: string;
  /** Node binary for the synthetic servers (default: this process's). */
  readonly nodePath?: string;
  /** The synthetic API key the demo's own shell env holds (default: random). */
  readonly apiKey?: string;
  /** Called as each stage starts; `cleanup` runs even after an error. */
  readonly onStage?: (stage: DemoStage, sandbox: DemoSandbox) => void | Promise<void>;
  /** Clean up on SIGINT/SIGTERM/SIGHUP, then exit 128+signal (the CLI command sets this). */
  readonly handleSignals?: boolean;
  readonly onInterrupt?: (signal: NodeJS.Signals) => void;
}

/** The demo project's .mcp.json: two bundled synthetic servers, the key left blank. */
export function demoConfig(sandbox: DemoSandbox, nodePath: string): Record<string, unknown> {
  // Under VS Code the CLI runs on Electron's binary, which needs this to act as Node.
  const electron: Record<string, string> = process.versions.electron
    ? { ELECTRON_RUN_AS_NODE: '1' }
    : {};
  const server = (role: string, env: Record<string, string>) => ({
    command: nodePath,
    args: [sandbox.serverScript, role, sandbox.root],
    ...(Object.keys(env).length ? { env } : {}),
  });
  return {
    mcpServers: {
      [DEMO_SERVERS.healthy]: server('notes', { ...electron }),
      [DEMO_SERVERS.missingKey]: server('weather', { [SYNTHETIC_API_KEY_NAME]: '', ...electron }),
    },
  };
}

function sandboxContext(
  sandbox: DemoSandbox,
  argv: string[],
  env: NodeJS.ProcessEnv,
  opts: DemoOptions,
  now: () => Date,
): CommandContext {
  const io: CliIo = {
    stdout: () => {},
    stderr: () => {},
    stdoutIsTTY: false,
    stdinIsTTY: false,
    ask: () => Promise.resolve(''),
    env,
    home: sandbox.home,
    now,
    processCwd: sandbox.project,
  };
  return {
    argv,
    rawArgv: argv,
    cwd: sandbox.project,
    mode: 'json',
    pretty: false,
    invocation: opts.invocation,
    version: opts.version,
    io,
    interactive: false,
    cmd: (...words) => commandLine(opts.invocation, words, sandbox.project, sandbox.project),
  };
}

interface Step {
  readonly step: 'doctor' | 'fix';
  readonly command: string;
  readonly result: CommandResult;
}

function trimReport(r: ServerReport) {
  return {
    name: r.name,
    state: r.state,
    ...(r.causeId ? { causeId: r.causeId } : {}),
    ...(r.sentence ? { sentence: r.sentence } : {}),
    ...(r.lastError ? { lastError: r.lastError } : {}),
    ...(r.lastPingMs !== undefined ? { lastPingMs: r.lastPingMs } : {}),
    ...(r.toolCount !== undefined ? { toolCount: r.toolCount } : {}),
  };
}

interface FixResultLike {
  server: string;
  stepId: string;
  applied: boolean;
  verifiedOutcome: string | null;
  detail?: string;
  after?: ServerReport;
}

/** The parts of each step's document the demo shows; findings point into these. */
function stepSummary(s: Step) {
  const doc = s.result.document!;
  const base = {
    step: s.step,
    command: s.command,
    outcome: doc.outcome,
    exitCode: doc.exitCode,
    summary: doc.summary,
  };
  if (s.step === 'doctor') {
    return { ...base, servers: ((doc.servers as ServerReport[]) ?? []).map(trimReport) };
  }
  const results = ((doc.results as FixResultLike[] | undefined) ?? []).map((r) => ({
    server: r.server,
    stepId: r.stepId,
    applied: r.applied,
    verifiedOutcome: r.verifiedOutcome,
    ...(r.detail ? { detail: r.detail } : {}),
    ...(r.after && r.stepId === 'retry.probe' ? { after: trimReport(r.after) } : {}),
  }));
  return {
    ...base,
    plan: doc.plan ?? [],
    results,
    ...(doc.verified ? { verified: doc.verified } : {}),
    ...(doc.backupPath ? { configBackedUp: true } : {}),
  };
}

/**
 * A step's own findings, re-pointed into `/steps/<index>` of the demo document. A pointer
 * into a part of the step the demo does not keep points at the step itself.
 */
function rebase(
  findings: readonly CliFinding[],
  index: number,
  body: Record<string, unknown>,
): CliFinding[] {
  const at = (p: string) =>
    resolvePointer(body, `/steps/${index}${p}`) === undefined
      ? `/steps/${index}`
      : `/steps/${index}${p}`;
  return findings
    .filter((f) => f.id !== 'host-session')
    .map((f) => ({ ...f, evidence: [...new Set(f.evidence.map(at))] }));
}

function installSignalHandlers(sandbox: DemoSandbox, opts: DemoOptions): () => void {
  if (!opts.handleSignals) return () => {};
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const handler = (signal: NodeJS.Signals) => {
    cleanupSandboxSync(sandbox);
    opts.onInterrupt?.(signal);
    process.exit(128 + (os.constants.signals[signal] ?? 2));
  };
  for (const s of signals) process.on(s, handler);
  return () => {
    for (const s of signals) process.off(s, handler);
  };
}

/**
 * Runs Watchdog's real doctor and fix against a temporary project with two synthetic
 * servers, then removes the project and stops every server it started, whatever happens.
 */
export async function runDemo(opts: DemoOptions): Promise<CommandResult> {
  const now = opts.now ?? (() => new Date());
  const tmpRoot = opts.tmpRoot ?? os.tmpdir();
  sweepStaleSandboxes(tmpRoot);
  const sandbox = createSandbox(tmpRoot);
  const removeHandlers = installSignalHandlers(sandbox, opts);
  // The demo's stand-in for a shell that exports the key; never the user's own env.
  const env: NodeJS.ProcessEnv = {
    [SYNTHETIC_API_KEY_NAME]: opts.apiKey ?? `demo-${randomBytes(16).toString('hex')}`,
  };
  const steps: Step[] = [];
  let cleanup: CleanupReport;
  try {
    await opts.onStage?.('sandbox', sandbox);
    fs.writeFileSync(
      path.join(sandbox.project, '.mcp.json'),
      `${JSON.stringify(demoConfig(sandbox, opts.nodePath ?? process.execPath), null, 2)}\n`,
    );

    await opts.onStage?.('doctor', sandbox);
    const names = Object.values(DEMO_SERVERS);
    const doctorArgs = ['--approve', names.join(',')];
    const doctor = await runDoctor(sandboxContext(sandbox, doctorArgs, env, opts, now), 'doctor');
    steps.push({
      step: 'doctor',
      command: commandLine(opts.invocation, ['doctor', ...doctorArgs], '.', '.'),
      result: doctor,
    });

    const failing = ((doctor.document?.servers as ServerReport[]) ?? [])
      .filter((s) => s.state !== 'healthy')
      .map((s) => s.name);
    if (failing.length > 0) {
      await opts.onStage?.('fix', sandbox);
      const fixArgs = ['--approve', failing.join(','), '--yes'];
      const fix = await fixCommand.run(sandboxContext(sandbox, fixArgs, env, opts, now));
      steps.push({
        step: 'fix',
        command: commandLine(opts.invocation, ['fix', ...fixArgs], '.', '.'),
        result: fix,
      });
    }
  } finally {
    try {
      await opts.onStage?.('cleanup', sandbox);
    } catch {
      /* cleanup runs regardless */
    }
    cleanup = await cleanupSandbox(sandbox);
    removeHandlers();
  }
  return demoResult(steps, cleanup, opts, now);
}

function demoResult(
  steps: readonly Step[],
  cleanup: CleanupReport,
  opts: DemoOptions,
  now: () => Date,
): CommandResult {
  const summaries = steps.map(stepSummary);
  const doctorDoc = steps[0]!.result.document!;
  const fixDoc = steps[1]?.result.document;
  const reports = (doctorDoc.servers as ServerReport[]) ?? [];
  const failed = reports.filter((r) => r.state !== 'healthy');
  const verified = fixDoc?.verification?.outcome;
  const cleanedUp = cleanup.tempDirRemoved && cleanup.processesLeftRunning === 0;
  const ok = failed.length > 0 && verified === 'resolved' && cleanedUp;
  const names = Object.values(DEMO_SERVERS).join(' and ');
  const body = {
    simulation: true,
    synthetic: {
      servers: [
        { name: DEMO_SERVERS.healthy, setup: 'healthy' },
        {
          name: DEMO_SERVERS.missingKey,
          setup: `${SYNTHETIC_API_KEY_NAME} is blank in .mcp.json; the demo's own shell env holds a synthetic key`,
        },
      ],
      network: false,
      userConfigRead: false,
    },
    steps: summaries,
    cleanup,
  };

  const findings: CliFinding[] = [
    finding({
      id: 'demo:simulation',
      subject: 'simulation',
      severity: 'info',
      statement: `Simulation: ${names} are synthetic MCP servers bundled with Watchdog, run from a temporary demo project. Your own MCP configs, home directory and keys were not read or changed, and nothing used the network.`,
      basis: 'observed',
      evidence: ['/synthetic'],
      source: 'config_files',
    }),
    ...probeFindings(
      reports.map((r) => ({ ...r, evidence: undefined })),
      '/steps/0/servers',
    ),
    ...(fixDoc ? rebase(fixDoc.findings, 1, body) : []),
    finding({
      id: 'demo:cleanup',
      subject: 'cleanup',
      severity: cleanedUp ? 'pass' : 'fail',
      statement: cleanedUp
        ? `Removed the temporary demo project. All ${cleanup.processesStarted} synthetic server processes Watchdog started have exited.`
        : `Cleanup incomplete: ${cleanup.tempDirRemoved ? '' : 'the temporary directory is still there; '}${cleanup.processesLeftRunning} synthetic server process(es) still running.`,
      basis: 'observed',
      evidence: ['/cleanup'],
      source: 'watchdog_probe',
    }),
  ];

  const failedText = failed
    .map((r) => `${r.name} failing${r.causeId ? ` (cause: ${r.causeId})` : ''}`)
    .join(', ');
  const summary = ok
    ? `Simulation on synthetic servers: Watchdog found ${failedText}, fixed it and verified the fix with its own connection.`
    : failed.length === 0
      ? 'Simulation on synthetic servers: the demo failure did not reproduce, so there was nothing to fix.'
      : `Simulation on synthetic servers: Watchdog found ${failedText}, but the fix ${verified ? `verified as ${verified}` : 'did not run'}${cleanedUp ? '' : ' and cleanup was incomplete'}.`;

  const doc: CliDocument = document(
    {
      command: 'demo',
      version: opts.version,
      now: now(),
      outcome: ok ? 'ok' : 'failing',
      summary,
      checked: `A temporary demo project whose .mcp.json lists ${names}, synthetic stdio servers bundled with Watchdog. Watchdog ran its real doctor, then fix --yes, against that project, then removed it.`,
      findings,
      verification: fixDoc?.verification ?? null,
      nextAction: {
        description:
          'Check your own MCP servers. Watchdog lists what it would start and asks before starting anything.',
        command: commandLine(opts.invocation, ['doctor'], '.', '.'),
        requiresApproval: true,
      },
    },
    body,
  );
  return { exitCode: doc.exitCode, document: doc, details: demoDetails(summaries, cleanup) };
}

/** The walkthrough printed in text mode, after the findings. */
function demoDetails(steps: ReturnType<typeof stepSummary>[], cleanup: CleanupReport): string {
  const lines = [
    'SIMULATION: synthetic servers in a temporary directory. Your config, home directory and keys were not touched.',
    '',
  ];
  for (const [i, s] of steps.entries()) {
    lines.push(`  ${i + 1}. ${s.step.padEnd(8)}$ ${s.command}`);
    if ('servers' in s) {
      lines.push(
        `     ${''.padEnd(8)}${s.servers.map((r) => `${r.name}: ${r.state}${r.causeId ? ` (${r.causeId})` : ''}`).join(', ')}`,
      );
    }
    if ('plan' in s) {
      const plan = (s.plan as Array<{ label: string }>).map((p) => p.label).join('; ');
      lines.push(`     ${''.padEnd(8)}plan: ${plan}`);
      if (s.verified) lines.push(`     ${''.padEnd(8)}verified: ${s.verified}`);
    }
  }
  lines.push(
    `  ${steps.length + 1}. cleanup ${cleanup.tempDirRemoved ? 'removed the temporary directory' : 'could not remove the temporary directory'}; ${cleanup.processesStarted} synthetic server processes started, ${cleanup.processesLeftRunning} left running`,
  );
  return lines.join('\n');
}
