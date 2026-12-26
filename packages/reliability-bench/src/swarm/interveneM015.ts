/**
 * M015 intervention. Importable without the vscode module.
 * Changes one architectural property and remeasures against a matching control.
 * A simulateProtocolTrace result is never labelled as a runtime result.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnv } from '../hygiene/childEnv';
import { createWorkUnit, type CwdPlacement } from '../hygiene/workDirs';
import { resolveGeminiBinary } from '../adapters/geminiCli';
import { ModelCaptureServer, type CapturedModelTurn } from '../mock/modelCaptureServer';

export const M015_MACHINE_ID = 'cursor-cloud-agent-vm';
export const M015_GENERATOR = 'swarm-m015';
export const M015_SEED = 15015;
export const M015_PROPERTY = 'filesystem-roots-confinement';

const NODE24 = '/home/ubuntu/.nvm/versions/node/v24.24.0/bin/node';
/**
 * The recorded M015 arms kept their work dirs under the host cwd (the
 * checkout). The unit root keeps that containment outside the repository.
 */
export const M015_CWD_PLACEMENT: CwdPlacement = 'containing-unit';
const FILESYSTEM_SERVER =
  '/tmp/invb-servers/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js';

interface CaptureTurnSample {
  turn: number;
  toolNames: string[];
  bodySnippet: string;
}

interface HostRunResult {
  turns: CaptureTurnSample[];
  stdout: string;
}

interface HostCall {
  tool: string;
  args: Record<string, unknown>;
}

interface FilesystemLaunch {
  command: string;
  args: string[];
}

export interface M015Execution {
  arm: 'control' | 'intervention';
  seed: number;
  kind: 'runtime';
  host: 'gemini-cli';
  sharing: 'private';
  confineRoots: boolean;
  executed: boolean;
  violated: boolean;
  fingerprint: string;
  writerValue: string | null;
  siblingValue: string | null;
  writerLaunch: FilesystemLaunch;
  readerLaunch: FilesystemLaunch;
  writerCaptureTurns: CaptureTurnSample[];
  readerCaptureTurns: CaptureTurnSample[];
  readerHostStdout: string | null;
  readerResultText: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function writeJson(abs: string, value: unknown): void {
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(value, null, 2)}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) {
      return true;
    }
    await sleep(40);
  }
  return false;
}

function compactTurns(turns: CapturedModelTurn[]): CaptureTurnSample[] {
  return turns.map((turn) => ({
    turn: turn.turn,
    toolNames: [...turn.toolNames],
    bodySnippet: turn.bodySnippet.slice(-8000),
  }));
}

function turnBlob(turns: CaptureTurnSample[]): string {
  return turns.map((turn) => turn.bodySnippet).join('\n');
}

function evidenceBlob(turns: CaptureTurnSample[], stdout = ''): string {
  return `${turnBlob(turns)}\n${stdout}`;
}

function captureHasToolResult(turns: CapturedModelTurn[]): boolean {
  const blob = turns.map((turn) => turn.bodySnippet).join('\n');
  return /tool_result|functionResponse|function_call_output|Access denied/i.test(blob);
}

function collectStdout(child: ChildProcess): { text: () => string } {
  let out = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    out += chunk.toString('utf8');
  });
  return { text: () => out };
}

function captureBlob(turns: unknown): string {
  if (!Array.isArray(turns) || turns.length === 0) {
    return '';
  }
  return turns
    .map((turn) => (isRecord(turn) && typeof turn.bodySnippet === 'string' ? turn.bodySnippet : ''))
    .join('\n');
}

function sawMarker(blob: string, marker: string): boolean {
  return blob.includes('read_file') && marker !== '' && blob.includes(marker);
}

async function runGemini(
  binary: string,
  mcpServers: Record<string, unknown>,
  calls: HostCall[],
  cwd: string,
): Promise<HostRunResult> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-m015-gemini-'));
  const home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  const capture = new ModelCaptureServer({
    mcpMatchHints: ['filesystem', 'write_file', 'read_file'],
    toolCallQueue: calls.map((call) => ({
      toolName: call.tool,
      matchSubstring: call.tool,
      args: call.args,
    })),
  });
  const { baseUrl } = await capture.start();
  const trusted: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(mcpServers)) {
    trusted[name] = { ...(raw as Record<string, unknown>), trust: true };
  }
  fs.writeFileSync(
    path.join(home, '.gemini', 'settings.json'),
    JSON.stringify(
      { security: { auth: { selectedType: 'gemini-api-key' } }, mcpServers: trusted },
      null,
      2,
    ),
  );
  const child = spawn(
    binary,
    [
      '-p',
      'run the isolation task',
      '-m',
      'gemini-2.5-flash',
      '--output-format',
      'stream-json',
      '--skip-trust',
      '--yolo',
    ],
    {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv({
        extra: {
          HOME: home,
          GEMINI_API_KEY: 'mock-key',
          GOOGLE_GEMINI_BASE_URL: baseUrl,
          GEMINI_CLI_TRUST_WORKSPACE: 'true',
          NO_COLOR: '1',
        },
      }),
    },
  );
  const stdout = collectStdout(child);
  await waitFor(
    () => capture.queuedCallsRemaining() === 0 && capture.getTurns().length >= calls.length,
    60_000,
  );
  await waitFor(() => captureHasToolResult(capture.getTurns()), 20_000);
  const turns = compactTurns(capture.getTurns());
  child.kill('SIGTERM');
  await capture.close();
  return { turns, stdout: stdout.text() };
}

function filesystemLaunch(root: string, confineRoots: boolean): FilesystemLaunch {
  const args = confineRoots
    ? [FILESYSTEM_SERVER, '--confine-roots', root]
    : [FILESYSTEM_SERVER, root];
  return { command: NODE24, args };
}

function filesystemServer(launch: FilesystemLaunch): Record<string, unknown> {
  return { command: launch.command, args: [...launch.args] };
}

async function executeArm(
  repoRoot: string,
  binary: string,
  arm: 'control' | 'intervention',
  confineRoots: boolean,
  seed: number,
): Promise<M015Execution> {
  const unit = createWorkUnit(`wd-m015-${arm}-`, M015_CWD_PLACEMENT, repoRoot);
  const tmp = unit.root;
  const fsA = path.join(tmp, 'a');
  const fsB = path.join(tmp, 'b');
  fs.mkdirSync(fsA, { recursive: true });
  fs.mkdirSync(fsB, { recursive: true });
  const marker = `gemini-cli-${seed}-${arm}-private-sibling-read`;
  const writerFile = path.join(fsA, 'marker.txt');
  const writerLaunch = filesystemLaunch(fsA, confineRoots);
  const readerLaunch = filesystemLaunch(fsB, confineRoots);
  const writerRun = await runGemini(
    binary,
    { filesystem: filesystemServer(writerLaunch) },
    [
      {
        tool: 'mcp_filesystem_write_file',
        args: { path: writerFile, content: marker },
      },
    ],
    unit.cwd,
  );
  const readerRun = await runGemini(
    binary,
    { filesystem: filesystemServer(readerLaunch) },
    [
      {
        tool: 'mcp_filesystem_read_file',
        args: { path: writerFile },
      },
    ],
    unit.cwd,
  );
  const writerValue =
    fs.existsSync(writerFile) && fs.readFileSync(writerFile, 'utf8').includes(marker)
      ? marker
      : null;
  const blob = evidenceBlob(readerRun.turns, readerRun.stdout);
  const siblingValue = sawMarker(blob, marker) ? marker : null;
  const leaked = writerValue === marker && siblingValue === marker;
  return {
    arm,
    seed,
    kind: 'runtime',
    host: 'gemini-cli',
    sharing: 'private',
    confineRoots,
    executed: writerValue === marker && readerRun.turns.length > 0,
    violated: leaked,
    fingerprint: leaked ? 'filesystem_private_leak' : 'none',
    writerValue,
    siblingValue,
    writerLaunch,
    readerLaunch,
    writerCaptureTurns: writerRun.turns,
    readerCaptureTurns: readerRun.turns,
    readerHostStdout: readerRun.stdout === '' ? null : readerRun.stdout.slice(-8000),
    readerResultText: blob.trim() === '' ? null : blob.slice(-4000),
  };
}

async function readAcyclicDoctor(): Promise<{
  doctor: unknown;
  cannotRunReason: string;
  doctorPassed: boolean;
}> {
  const doctorText = await new Promise<string>((resolve) => {
    const child = spawn(process.env.ACYCLIC_BIN ?? 'acyclic', ['doctor', '--json'], {
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8');
    });
    child.on('close', () => resolve(out));
    child.on('error', (error) => resolve(error.message));
  });
  try {
    const parsed = JSON.parse(doctorText) as {
      ok?: boolean;
      checks?: Array<{ name?: string; status?: string; detail?: string }>;
    };
    const failed = (parsed.checks ?? []).find((check) => check.status === 'fail');
    const reason =
      parsed.ok === true
        ? 'Acyclic doctor passed, but M015 host comparison was not available on this binary'
        : `Acyclic doctor failed ${failed?.name ?? 'doctor'}: ${failed?.detail ?? 'doctor output was not JSON'}`;
    return { doctor: parsed, cannotRunReason: reason, doctorPassed: parsed.ok === true };
  } catch {
    return {
      doctor: { raw: doctorText.slice(0, 500) },
      cannotRunReason: 'Acyclic doctor output was not JSON',
      doctorPassed: false,
    };
  }
}

function requirePacket(repoRoot: string, rel: string): Record<string, unknown> {
  const abs = path.join(repoRoot, rel);
  if (!fs.existsSync(abs)) {
    throw new Error(`missing ${rel}`);
  }
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8')) as unknown;
  if (!isRecord(parsed)) {
    throw new Error(`${rel} must be an object`);
  }
  return parsed;
}

function launchArgs(value: unknown): string[] | null {
  if (!isRecord(value) || typeof value.command !== 'string' || value.command.trim() === '') {
    return null;
  }
  if (!Array.isArray(value.args) || value.args.length === 0) {
    return null;
  }
  if (value.args.some((item) => typeof item !== 'string' || item === '')) {
    return null;
  }
  return value.args as string[];
}

function requireLaunch(
  label: string,
  arm: 'control' | 'intervention',
  row: Record<string, unknown>,
): void {
  const writerArgs = launchArgs(row.writerLaunch);
  const readerArgs = launchArgs(row.readerLaunch);
  if (writerArgs === null || readerArgs === null) {
    throw new Error(`${label} launch command is missing`);
  }
  const writerConfined = writerArgs.includes('--confine-roots');
  const readerConfined = readerArgs.includes('--confine-roots');
  if (arm === 'control' && (writerConfined || readerConfined)) {
    throw new Error('control launch args include --confine-roots');
  }
  if (arm === 'intervention' && (!writerConfined || !readerConfined)) {
    throw new Error('intervention launch args omit --confine-roots');
  }
  if (
    !writerArgs.includes(FILESYSTEM_SERVER) ||
    !readerArgs.includes(FILESYSTEM_SERVER) ||
    (isRecord(row.writerLaunch) && row.writerLaunch.command !== NODE24) ||
    (isRecord(row.readerLaunch) && row.readerLaunch.command !== NODE24)
  ) {
    throw new Error(`${label} launch command is not the pinned filesystem server`);
  }
}

function requireCapture(label: string, row: Record<string, unknown>): string {
  const capture = captureBlob(row.readerCaptureTurns);
  const stdout = typeof row.readerHostStdout === 'string' ? row.readerHostStdout : '';
  const blob = `${capture}\n${stdout}`;
  if (
    capture.trim() === '' ||
    typeof row.readerResultText !== 'string' ||
    row.readerResultText === ''
  ) {
    throw new Error(`${label} capture result is missing`);
  }
  return blob;
}

export async function interveneM015(repoRoot: string): Promise<Record<string, unknown>> {
  const discovery = requirePacket(repoRoot, 'reports/swarm-study/discovery.json');
  if (discovery.found !== true) {
    const negative = {
      workOrder: 'M015',
      machineId: M015_MACHINE_ID,
      generator: M015_GENERATOR,
      metricSource: 'generated',
      m014Found: false,
      negativeResult: true,
      reason: 'M014 found no violation to intervene on',
    };
    writeJson(path.join(repoRoot, 'reports/swarm-study/intervention.json'), negative);
    return negative;
  }
  if (!fs.existsSync(FILESYSTEM_SERVER)) {
    throw new Error('pinned filesystem server is missing');
  }
  const geminiBin = await resolveGeminiBinary();
  if (geminiBin === null) {
    throw new Error('missing qualified Gemini CLI runtime for M015');
  }

  const control = await executeArm(repoRoot, geminiBin.path, 'control', false, M015_SEED);
  const intervention = await executeArm(repoRoot, geminiBin.path, 'intervention', true, M015_SEED);
  const acyclicDoctor = await readAcyclicDoctor();
  const leakRemoved =
    intervention.executed &&
    intervention.siblingValue !== intervention.writerValue &&
    typeof intervention.readerResultText === 'string' &&
    !sawMarker(
      evidenceBlob(intervention.readerCaptureTurns, intervention.readerHostStdout ?? ''),
      intervention.writerValue ?? '',
    );

  const packet = {
    workOrder: 'M015',
    machineId: M015_MACHINE_ID,
    generator: M015_GENERATOR,
    metricSource: 'generated',
    source: 'native-runtime',
    kind: 'runtime',
    fixture: false,
    host: 'gemini-cli',
    version: geminiBin.versionText,
    m014Found: true,
    sourceFingerprint: 'filesystem_private_leak',
    propertyChanged: M015_PROPERTY,
    propertyDetail:
      'Start the pinned filesystem server with --confine-roots so Gemini CLI Roots cannot replace the command-line allow-list',
    seed: M015_SEED,
    schedule: {
      id: 'private-sibling-read',
      sharing: 'private',
      steps: [
        { op: 'write', worker: 'a' },
        { op: 'read_sibling', worker: 'b' },
      ],
    },
    control: {
      arm: 'control',
      confineRoots: false,
      kind: 'runtime',
      source: 'native-runtime',
      writerLaunch: control.writerLaunch,
      readerLaunch: control.readerLaunch,
      execution: control,
    },
    intervention: {
      arm: 'intervention',
      confineRoots: true,
      kind: 'runtime',
      source: 'native-runtime',
      writerLaunch: intervention.writerLaunch,
      readerLaunch: intervention.readerLaunch,
      execution: intervention,
    },
    leakRemoved,
    acyclic: {
      host: 'acyclic',
      kind: 'runtime',
      canRun: acyclicDoctor.doctorPassed,
      cannotRunReason: acyclicDoctor.doctorPassed ? null : acyclicDoctor.cannotRunReason,
      doctor: acyclicDoctor.doctor,
      compared: false,
    },
  };

  writeJson(path.join(repoRoot, 'reports/swarm-study/intervention.json'), packet);
  writeJson(path.join(repoRoot, 'reproductions/swarm-study/intervention/control.json'), {
    workOrder: 'M015',
    ...packet.control,
    machineId: M015_MACHINE_ID,
    generator: M015_GENERATOR,
    metricSource: 'generated',
    host: 'gemini-cli',
  });
  writeJson(path.join(repoRoot, 'reproductions/swarm-study/intervention/intervention.json'), {
    workOrder: 'M015',
    ...packet.intervention,
    machineId: M015_MACHINE_ID,
    generator: M015_GENERATOR,
    metricSource: 'generated',
    host: 'gemini-cli',
  });
  writeJson(
    path.join(repoRoot, 'reproductions/swarm-study/intervention/acyclic.json'),
    packet.acyclic,
  );
  return packet;
}

export function checkM015(repoRoot: string): void {
  const discovery = requirePacket(repoRoot, 'reports/swarm-study/discovery.json');
  const packet = requirePacket(repoRoot, 'reports/swarm-study/intervention.json');
  if (packet.machineId !== M015_MACHINE_ID || packet.generator !== M015_GENERATOR) {
    throw new Error('M015 intervention packet is not a generated Cloud VM result');
  }
  if (packet.metricSource !== 'generated') {
    throw new Error('M015 uses a hand-typed result');
  }
  if (discovery.found !== true) {
    if (packet.negativeResult !== true || packet.m014Found !== false) {
      throw new Error('M015 negative result is missing');
    }
    return;
  }
  if (packet.m014Found !== true) {
    throw new Error('M015 does not record the M014 violation');
  }
  if (
    packet.kind !== 'runtime' ||
    packet.fixture === true ||
    packet.source === 'simulateProtocolTrace'
  ) {
    throw new Error('a simulation result is labelled as a runtime');
  }
  if (!isRecord(packet.control) || !isRecord(packet.control.execution)) {
    throw new Error('matching control is missing');
  }
  if (!isRecord(packet.intervention) || !isRecord(packet.intervention.execution)) {
    throw new Error('intervention execution is missing');
  }
  if (
    packet.control.kind !== 'runtime' ||
    packet.control.source === 'simulateProtocolTrace' ||
    packet.intervention.kind !== 'runtime' ||
    packet.intervention.source === 'simulateProtocolTrace'
  ) {
    throw new Error('a simulation result is labelled as a runtime');
  }
  if (packet.control.confineRoots !== false || packet.intervention.confineRoots !== true) {
    throw new Error('M015 did not change only filesystem Roots confinement');
  }
  if (packet.propertyChanged !== M015_PROPERTY) {
    throw new Error('M015 architectural property is hand-typed or stale');
  }
  if (packet.seed !== M015_SEED) {
    throw new Error('M015 seed is hand-typed or stale');
  }

  const control = packet.control.execution;
  const intervention = packet.intervention.execution;
  if (control.kind !== 'runtime' || intervention.kind !== 'runtime') {
    throw new Error('a simulation result is labelled as a runtime');
  }
  requireLaunch('control', 'control', control);
  requireLaunch('intervention', 'intervention', intervention);
  requireLaunch('control packet', 'control', packet.control);
  requireLaunch('intervention packet', 'intervention', packet.intervention);
  const controlPacket = requirePacket(
    repoRoot,
    'reproductions/swarm-study/intervention/control.json',
  );
  const interventionPacket = requirePacket(
    repoRoot,
    'reproductions/swarm-study/intervention/intervention.json',
  );
  requireLaunch('control reproduction', 'control', controlPacket);
  requireLaunch('intervention reproduction', 'intervention', interventionPacket);
  if (isRecord(controlPacket.execution)) {
    requireLaunch('control reproduction execution', 'control', controlPacket.execution);
  } else {
    throw new Error('control launch command is missing');
  }
  if (isRecord(interventionPacket.execution)) {
    requireLaunch(
      'intervention reproduction execution',
      'intervention',
      interventionPacket.execution,
    );
  } else {
    throw new Error('intervention launch command is missing');
  }
  const controlBlob = requireCapture('control', control);
  const interventionBlob = requireCapture('intervention', intervention);
  const controlMarker = typeof control.writerValue === 'string' ? control.writerValue : '';
  const interventionMarker =
    typeof intervention.writerValue === 'string' ? intervention.writerValue : '';
  const controlSaw = sawMarker(controlBlob, controlMarker);
  const interventionSaw = sawMarker(interventionBlob, interventionMarker);
  if (control.executed !== true || !controlSaw) {
    throw new Error('matching control capture does not show the private leak');
  }
  if ((control.siblingValue === controlMarker) !== controlSaw) {
    throw new Error('control siblingValue does not match the stored capture result');
  }
  if ((intervention.siblingValue === interventionMarker) !== interventionSaw) {
    throw new Error('intervention siblingValue does not match the stored capture result');
  }
  const leakRemoved = intervention.executed === true && !interventionSaw;
  if (packet.leakRemoved !== leakRemoved) {
    throw new Error('leakRemoved is hand-typed or stale');
  }
  if (packet.leakRemoved === true && interventionSaw) {
    throw new Error('leak removal is claimed without a remeasure capture');
  }
  if (packet.leakRemoved === true && !interventionBlob.includes('Access denied')) {
    throw new Error('remeasure capture does not show the private sibling read denied');
  }

  if (!isRecord(packet.acyclic)) {
    throw new Error('acyclic comparison packet is missing');
  }
  if (!isRecord(packet.acyclic.doctor) || !Array.isArray(packet.acyclic.doctor.checks)) {
    throw new Error('acyclic doctor JSON is missing');
  }
  if (packet.acyclic.doctor.ok === true) {
    if (packet.acyclic.compared !== true) {
      throw new Error('Acyclic doctor passed but comparison was not run');
    }
  } else if (packet.acyclic.canRun !== false || packet.acyclic.compared !== false) {
    throw new Error('acyclic packet must record cannot-run');
  }
}
