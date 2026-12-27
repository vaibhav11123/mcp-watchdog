/**
 * Native-runtime qualification for M016. Importable without the vscode module.
 * Drives Claude, Codex, and Gemini CLI through the capture server with mock
 * credentials. Records the tool names each host actually offers. A fixture is
 * never labelled as a native runtime. A missing host fails closed.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnv } from '../hygiene/childEnv';
import { killTree } from './exec';
import { resolveClaudeBinary, runClaudeCodeScenario } from '../adapters/claudeCode';
import { resolveCodexBinary, runCodexModelScenario } from '../adapters/codex';
import {
  resolveGeminiBinary,
  runGeminiCliScenario,
  type GeminiBinaryInfo,
} from '../adapters/geminiCli';
import {
  EXCLUDED_BUILTIN_CLASSES,
  agentDefinitionMarkdown,
  runGeminiProcess,
  type AgentMcpServer,
} from '../effectiveAccess/x9/runner';
import {
  ScriptedGeminiServer,
  lastFunctionResponses,
  type ScriptedGeminiPolicy,
} from '../mock/scriptedGeminiServer';
import {
  DELEGATION_CHILD_COUNTS,
  PROBE_TOOL,
  QUALIFY_SERVER_KEY,
  SWARM_QUALIFICATION_SCHEMA,
  assertQualificationModel,
  delegationPolicy,
  delegationVerdict,
  parallelCallsPolicy,
  parallelVerdict,
  parseProbeLog,
  qualifyChildBody,
  qualifyChildName,
  qualifyChildServerKey,
  type DelegationResult,
  type ParallelCallsResult,
  type ProbeInterval,
  type RouteQualification,
  type SwarmQualificationPacket,
} from './qualifyGemini';
import { readLinuxProcess, type LinuxProcessSample } from './processIdentity';

export type ObservationStatus = 'observed' | 'unsupported';

export type CancelBasis = 'none' | 'exercised' | 'tool-used';

export interface CancelEvidence {
  exercised: boolean;
  toolOffered: string | null;
  toolUsed: boolean;
  processExitSeen: boolean;
  usedTools: string[];
  basis: CancelBasis;
}

export interface QualificationPacket {
  workOrder: 'M016';
  host: 'claude' | 'codex' | 'gemini-cli' | 'acyclic';
  kind: 'runtime';
  label: string;
  fixture: false;
  machineId: 'cursor-cloud-agent-vm';
  binaryPath: string;
  version: string;
  hostPresent: true;
  captureServer: boolean;
  mockCredentials: boolean;
  observedTools: string[];
  usedTools: string[];
  observation: {
    spawn: ObservationStatus;
    mcpChildren: ObservationStatus;
    cancel: ObservationStatus;
    processIdentity: ObservationStatus;
  };
  cancelEvidence: CancelEvidence;
  cancelObservedFromProcessExitAlone: boolean;
  cancelObservationConsistent: boolean;
  processIdentity: { pid: number; startId: string } | null;
  mcpChildCount: number;
  scenarioVerdict?: string;
  notes: string[];
}

const QUAL_DIR = path.join('reproductions', 'swarm-study', 'qualification');
const SPAWN_TOOL = /^(agent|task|spawn_agent|spawn|subagent|invoke_agent)$/i;
const CANCEL_TOOL = /^(cancel|interrupt|kill|close_agent)$/i;

function cmdlineOf(pid: number): string {
  try {
    return fs.readFileSync(path.join('/proc', String(pid), 'cmdline'), 'utf8').replace(/\0/g, ' ');
  } catch {
    return '';
  }
}

function listLinuxPids(): number[] {
  try {
    return fs
      .readdirSync('/proc')
      .filter((name) => /^\d+$/.test(name))
      .map((name) => Number(name));
  } catch {
    return [];
  }
}

function sampleMatching(needles: readonly string[]): LinuxProcessSample[] {
  const found: LinuxProcessSample[] = [];
  for (const pid of listLinuxPids()) {
    const cmd = cmdlineOf(pid).toLowerCase();
    if (cmd.includes('tmux') || cmd.includes('launch-capture') || cmd.includes('swarm-qualify')) {
      continue;
    }
    if (needles.some((needle) => cmd.includes(needle.toLowerCase()))) {
      const sample = readLinuxProcess(pid);
      if (sample !== null) {
        found.push(sample);
      }
    }
  }
  return found;
}

function sampleHost(binaryPath: string, binaryName: string): LinuxProcessSample[] {
  const resolved = binaryPath.toLowerCase();
  return sampleMatching([resolved, `/${binaryName}`, `${binaryName} `]).filter((sample) => {
    const cmd = cmdlineOf(sample.pid).toLowerCase();
    return cmd.includes(resolved) || cmd.includes(`/${binaryName}`) || cmd.startsWith(binaryName);
  });
}

function uniqueTools(names: readonly string[]): string[] {
  return [...new Set(names.filter((name) => name.trim().length > 0))].sort();
}

function hasTool(tools: readonly string[], pattern: RegExp): boolean {
  return tools.some((name) => toolMatches(name, pattern));
}

function toolMatches(name: string, pattern: RegExp): boolean {
  const tail = name.split(/[:./]/).pop() ?? name;
  return pattern.test(name) || pattern.test(tail);
}

function cancelToolName(tools: readonly string[]): string | null {
  return tools.find((name) => toolMatches(name, CANCEL_TOOL)) ?? null;
}

function cancelToolUsed(usedTools: readonly string[]): boolean {
  return usedTools.some((name) => toolMatches(name, CANCEL_TOOL));
}

function cancelEvidenceFrom(input: {
  tools: readonly string[];
  usedTools: readonly string[];
  exercised: boolean;
  processExitSeen: boolean;
}): CancelEvidence {
  const toolOffered = cancelToolName(input.tools);
  const toolUsed = cancelToolUsed(input.usedTools);
  const basis: CancelBasis = input.exercised
    ? 'exercised'
    : toolOffered !== null && toolUsed
      ? 'tool-used'
      : 'none';
  return {
    exercised: input.exercised,
    toolOffered,
    toolUsed,
    processExitSeen: input.processExitSeen,
    usedTools: uniqueTools(input.usedTools),
    basis,
  };
}

function cancelObservedFromProcessExitAlone(
  observationCancel: ObservationStatus,
  evidence: CancelEvidence,
): boolean {
  return (
    observationCancel === 'observed' &&
    evidence.processExitSeen &&
    !evidence.exercised &&
    !evidence.toolUsed
  );
}

function cancelObservationConsistent(
  observationCancel: ObservationStatus,
  evidence: CancelEvidence,
): boolean {
  if (cancelObservedFromProcessExitAlone(observationCancel, evidence)) {
    return false;
  }
  const enough = evidence.exercised || (evidence.toolOffered !== null && evidence.toolUsed);
  if (observationCancel === 'observed') {
    return enough && (evidence.basis === 'exercised' || evidence.basis === 'tool-used');
  }
  return !enough && evidence.basis === 'none';
}

async function sampleDuring<T>(
  binaryPath: string,
  binaryName: string,
  run: () => Promise<T>,
): Promise<{ result: T; samples: LinuxProcessSample[]; mcpChildren: LinuxProcessSample[] }> {
  const samples: LinuxProcessSample[] = [];
  const mcpChildren: LinuxProcessSample[] = [];
  const seen = new Set<string>();
  const timer = setInterval(() => {
    for (const sample of sampleHost(binaryPath, binaryName)) {
      const key = `${sample.pid}:${sample.startId}`;
      if (!seen.has(key)) {
        seen.add(key);
        samples.push(sample);
      }
    }
    for (const sample of sampleMatching(['barrieraggregatormain', 'catalogguardproxymain'])) {
      const key = `${sample.pid}:${sample.startId}`;
      if (!mcpChildren.some((row) => `${row.pid}:${row.startId}` === key)) {
        mcpChildren.push(sample);
      }
    }
  }, 80);
  try {
    const result = await run();
    return { result, samples, mcpChildren };
  } finally {
    clearInterval(timer);
  }
}

async function identityGone(sample: LinuxProcessSample): Promise<boolean> {
  for (let i = 0; i < 20; i += 1) {
    const now = readLinuxProcess(sample.pid);
    if (now === null || now.startId !== sample.startId) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function writePacket(repoRoot: string, fileName: string, packet: QualificationPacket): string {
  const dir = path.join(repoRoot, QUAL_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const abs = path.join(dir, fileName);
  fs.writeFileSync(abs, `${JSON.stringify(packet, null, 2)}\n`);
  return abs;
}

function observationFrom(input: {
  tools: string[];
  samples: LinuxProcessSample[];
  mcpChildren: LinuxProcessSample[];
  mcpToolsSeen: boolean;
  cancelEvidence: CancelEvidence;
}): QualificationPacket['observation'] {
  const cancelObserved =
    input.cancelEvidence.exercised ||
    (input.cancelEvidence.toolOffered !== null && input.cancelEvidence.toolUsed);
  return {
    spawn: hasTool(input.tools, SPAWN_TOOL) ? 'observed' : 'unsupported',
    mcpChildren: input.mcpChildren.length > 0 || input.mcpToolsSeen ? 'observed' : 'unsupported',
    cancel: cancelObserved ? 'observed' : 'unsupported',
    processIdentity: input.samples.length > 0 ? 'observed' : 'unsupported',
  };
}

function usedToolsFromGamma(invokedLive: boolean, gammaName: string): string[] {
  return invokedLive ? [gammaName] : [];
}

export async function qualifyClaude(repoRoot: string): Promise<QualificationPacket> {
  const binary = await resolveClaudeBinary();
  if (binary === null) {
    throw new Error('missing host: claude');
  }
  const native = await sampleDuring(binary.path, 'claude', () =>
    runClaudeCodeScenario({
      scenario: 'C',
      invokeGamma: true,
      repoRoot,
      claudeBin: binary.path,
      useBare: false,
    }),
  );
  const sampled = await sampleDuring(binary.path, 'claude', () =>
    runClaudeCodeScenario({
      scenario: 'C',
      invokeGamma: true,
      repoRoot,
      claudeBin: binary.path,
      useBare: true,
    }),
  );
  if (sampled.result.verdict === 'HARNESS_ERROR' || sampled.result.observedModelFacing !== true) {
    throw new Error(`claude capture-server qualification failed: ${sampled.result.verdict}`);
  }
  if (native.result.observedModelFacing !== true) {
    throw new Error('claude native tool capture failed');
  }
  const identity = sampled.samples[0] ?? native.samples[0] ?? null;
  const tools = uniqueTools([...native.result.offeredTools, ...sampled.result.offeredTools]);
  if (tools.length === 0) {
    throw new Error('claude offered no captured tool names');
  }
  const usedTools = uniqueTools([
    ...usedToolsFromGamma(native.result.gammaInvokedLive, 'mcp__watchdog_test__gamma'),
    ...usedToolsFromGamma(sampled.result.gammaInvokedLive, 'mcp__watchdog_test__gamma'),
  ]);
  const processExitSeen = identity !== null && (await identityGone(identity));
  const cancelEvidence = cancelEvidenceFrom({
    tools,
    usedTools,
    exercised: false,
    processExitSeen,
  });
  const observation = observationFrom({
    tools,
    samples: [...native.samples, ...sampled.samples],
    mcpChildren: [...native.mcpChildren, ...sampled.mcpChildren],
    mcpToolsSeen:
      sampled.result.turn1ModelTools.length > 0 || native.result.turn1ModelTools.length > 0,
    cancelEvidence,
  });
  return {
    workOrder: 'M016',
    host: 'claude',
    kind: 'runtime',
    label: 'Claude',
    fixture: false,
    machineId: 'cursor-cloud-agent-vm',
    binaryPath: binary.path,
    version: binary.versionText,
    hostPresent: true,
    captureServer: true,
    mockCredentials: true,
    observedTools: tools,
    usedTools,
    observation,
    cancelEvidence,
    cancelObservedFromProcessExitAlone: cancelObservedFromProcessExitAlone(
      observation.cancel,
      cancelEvidence,
    ),
    cancelObservationConsistent: cancelObservationConsistent(observation.cancel, cancelEvidence),
    processIdentity: identity === null ? null : { pid: identity.pid, startId: identity.startId },
    mcpChildCount: Math.max(sampled.mcpChildren.length, native.mcpChildren.length),
    scenarioVerdict: sampled.result.verdict,
    notes: [
      'Driven through the capture server with mock Anthropic credentials.',
      'Native tool names include a non-bare Claude launch so Agent can be observed.',
      'Cancel is observed only when a cancel operation ran or a cancel tool was offered and used. A normal process exit is not a cancel.',
      'Fixture calibration does not replace this native qualification.',
    ],
  };
}

export async function qualifyCodex(repoRoot: string): Promise<QualificationPacket> {
  const binary = await resolveCodexBinary();
  if (binary === null) {
    throw new Error('missing host: codex');
  }
  const sampled = await sampleDuring(binary.path === 'codex' ? 'codex' : binary.path, 'codex', () =>
    runCodexModelScenario({
      scenario: 'C',
      enableListChangedFlag: true,
      invokeGamma: true,
      repoRoot,
      codexBin: binary.path,
    }),
  );
  if (sampled.result.verdict === 'HARNESS_ERROR' || sampled.result.observedModelFacing !== true) {
    throw new Error(`codex capture-server qualification failed: ${sampled.result.verdict}`);
  }
  const identity = sampled.samples[0] ?? null;
  const tools = uniqueTools([...sampled.result.offeredTools, ...sampled.result.statusCatalogTools]);
  if (tools.length === 0) {
    throw new Error('codex offered no captured tool names');
  }
  const usedTools = usedToolsFromGamma(sampled.result.gammaInvokedLive, 'gamma');
  const processExitSeen = identity !== null && (await identityGone(identity));
  const cancelEvidence = cancelEvidenceFrom({
    tools,
    usedTools,
    exercised: false,
    processExitSeen,
  });
  const observation = observationFrom({
    tools,
    samples: sampled.samples,
    mcpChildren: sampled.mcpChildren,
    mcpToolsSeen: sampled.result.turn1ModelTools.length > 0,
    cancelEvidence,
  });
  return {
    workOrder: 'M016',
    host: 'codex',
    kind: 'runtime',
    label: 'Codex',
    fixture: false,
    machineId: 'cursor-cloud-agent-vm',
    binaryPath: binary.path,
    version: binary.versionText,
    hostPresent: true,
    captureServer: true,
    mockCredentials: true,
    observedTools: tools,
    usedTools,
    observation,
    cancelEvidence,
    cancelObservedFromProcessExitAlone: cancelObservedFromProcessExitAlone(
      observation.cancel,
      cancelEvidence,
    ),
    cancelObservationConsistent: cancelObservationConsistent(observation.cancel, cancelEvidence),
    processIdentity: identity === null ? null : { pid: identity.pid, startId: identity.startId },
    mcpChildCount: sampled.mcpChildren.length,
    scenarioVerdict: sampled.result.verdict,
    notes: [
      'Driven through the capture server with a mock model provider.',
      'Cancel is observed only when a cancel operation ran or a cancel tool was offered and used. Offering close_agent without using it is not a cancel.',
      'Fixture calibration does not replace this native qualification.',
    ],
  };
}

export async function qualifyGemini(repoRoot: string): Promise<QualificationPacket> {
  const binary = await resolveGeminiBinary(undefined, repoRoot);
  if (binary === null) {
    throw new Error('missing host: gemini');
  }
  const sampled = await sampleDuring(
    binary.path === 'gemini' ? 'gemini' : binary.path,
    'gemini',
    () =>
      runGeminiCliScenario({
        scenario: 'C',
        invokeGamma: true,
        repoRoot,
        geminiBin: binary.path,
      }),
  );
  if (sampled.result.verdict === 'HARNESS_ERROR' || sampled.result.observedModelFacing !== true) {
    throw new Error(`gemini capture-server qualification failed: ${sampled.result.verdict}`);
  }
  const identity = sampled.samples[0] ?? null;
  const tools = uniqueTools(sampled.result.offeredTools);
  if (tools.length === 0) {
    throw new Error('gemini offered no captured tool names');
  }
  const usedTools = usedToolsFromGamma(sampled.result.gammaInvokedLive, 'mcp_watchdog_test_gamma');
  const processExitSeen = identity !== null && (await identityGone(identity));
  const cancelEvidence = cancelEvidenceFrom({
    tools,
    usedTools,
    exercised: false,
    processExitSeen,
  });
  const observation = observationFrom({
    tools,
    samples: sampled.samples,
    mcpChildren: sampled.mcpChildren,
    mcpToolsSeen: sampled.result.turn1ModelTools.length > 0,
    cancelEvidence,
  });
  return {
    workOrder: 'M016',
    host: 'gemini-cli',
    kind: 'runtime',
    label: 'Gemini CLI',
    fixture: false,
    machineId: 'cursor-cloud-agent-vm',
    binaryPath: binary.path,
    version: binary.versionText,
    hostPresent: true,
    captureServer: true,
    mockCredentials: true,
    observedTools: tools,
    usedTools,
    observation,
    cancelEvidence,
    cancelObservedFromProcessExitAlone: cancelObservedFromProcessExitAlone(
      observation.cancel,
      cancelEvidence,
    ),
    cancelObservationConsistent: cancelObservationConsistent(observation.cancel, cancelEvidence),
    processIdentity: identity === null ? null : { pid: identity.pid, startId: identity.startId },
    mcpChildCount: sampled.mcpChildren.length,
    scenarioVerdict: sampled.result.verdict,
    notes: [
      'Driven through the capture server with a mock Gemini API key.',
      'Cancel is observed only when a cancel operation ran or a cancel tool was offered and used. A normal process exit is not a cancel.',
      'Fixture calibration does not replace this native qualification.',
    ],
  };
}

function encodeMcp(message: unknown): string {
  return `${JSON.stringify(message)}\n`;
}

async function readMcpMessage(
  buffer: { text: string },
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const newline = buffer.text.indexOf('\n');
    if (newline >= 0) {
      const line = buffer.text.slice(0, newline).trim();
      buffer.text = buffer.text.slice(newline + 1);
      if (line.length > 0) {
        return JSON.parse(line) as Record<string, unknown>;
      }
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timeout waiting for Acyclic MCP message');
}

async function resolveAcyclicBinary(): Promise<{ path: string; versionText: string } | null> {
  const candidates = [
    process.env.ACYCLIC_BIN,
    path.join(process.env.HOME ?? '', '.local', 'bin', 'acyclic'),
    'acyclic',
  ].filter((item): item is string => typeof item === 'string' && item.length > 0);
  for (const candidate of candidates) {
    const version = await new Promise<{ code: number; out: string }>((resolve) => {
      const child = spawn(candidate, ['--version'], {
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
      child.on('close', (code) => resolve({ code: code ?? 1, out: out.trim() }));
      child.on('error', () => resolve({ code: 127, out: '' }));
    });
    if (version.code === 0 && version.out.length > 0) {
      return { path: candidate, versionText: version.out };
    }
  }
  return null;
}

export async function qualifyAcyclic(repoRoot: string): Promise<QualificationPacket> {
  void repoRoot;
  const binary = await resolveAcyclicBinary();
  if (binary === null) {
    throw new Error('missing host: acyclic');
  }
  // The npm `acyclic` is a node launcher whose child is the native server, so
  // the server runs in its own process group and is stopped as a group.
  const child = spawn(binary.path, ['mcp'], {
    env: childEnv(),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  }) as ChildProcessWithoutNullStreams;
  const stop = (): void => {
    if (child.pid !== undefined) {
      killTree(child.pid, 'SIGTERM');
    }
  };
  const buffer = { text: '' };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buffer.text += chunk;
  });
  const identitySample = child.pid !== undefined ? readLinuxProcess(child.pid) : null;
  try {
    child.stdin.write(
      encodeMcp({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'mcp-watchdog-m016', version: '0.6.1' },
        },
      }),
    );
    await readMcpMessage(buffer, 10_000);
    child.stdin.write(encodeMcp({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    child.stdin.write(encodeMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));
    const listed = await readMcpMessage(buffer, 10_000);
    const result = listed.result as { tools?: Array<{ name?: string }> } | undefined;
    const tools = uniqueTools((result?.tools ?? []).map((tool) => tool.name ?? ''));
    const mcpChildren =
      child.pid === undefined
        ? []
        : sampleMatching(['acyclic']).filter((sample) => sample.ppid === child.pid);
    const usedTools: string[] = [];
    let cancelExercised = false;
    const offeredCancel = cancelToolName(tools);
    if (offeredCancel !== null) {
      child.stdin.write(
        encodeMcp({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: offeredCancel, arguments: {} },
        }),
      );
      try {
        const cancelled = await readMcpMessage(buffer, 10_000);
        cancelExercised = cancelled.error === undefined && cancelled.result !== undefined;
        if (cancelExercised) {
          usedTools.push(offeredCancel);
        }
      } catch {
        cancelExercised = false;
      }
    }
    child.stdin.end();
    stop();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const processExitSeen = identitySample !== null && (await identityGone(identitySample));
    const cancelEvidence = cancelEvidenceFrom({
      tools,
      usedTools,
      exercised: cancelExercised,
      processExitSeen,
    });
    const observation = observationFrom({
      tools,
      samples: identitySample === null ? [] : [identitySample],
      mcpChildren,
      mcpToolsSeen: tools.length > 0,
      cancelEvidence,
    });
    return {
      workOrder: 'M016',
      host: 'acyclic',
      kind: 'runtime',
      label: 'Acyclic',
      fixture: false,
      machineId: 'cursor-cloud-agent-vm',
      binaryPath: binary.path,
      version: binary.versionText,
      hostPresent: true,
      captureServer: false,
      mockCredentials: false,
      observedTools: tools,
      usedTools,
      observation,
      cancelEvidence,
      cancelObservedFromProcessExitAlone: cancelObservedFromProcessExitAlone(
        observation.cancel,
        cancelEvidence,
      ),
      cancelObservationConsistent: cancelObservationConsistent(observation.cancel, cancelEvidence),
      processIdentity:
        identitySample === null
          ? null
          : { pid: identitySample.pid, startId: identitySample.startId },
      mcpChildCount: mcpChildren.length,
      notes: [
        tools.length === 0
          ? 'Acyclic MCP tools/list returned no tool names on this binary.'
          : 'Qualified from the installed Acyclic MCP server tools/list.',
        'Cancel is observed only when a cancel tool was offered and the run used it. Closing the MCP process after tools/list is not a cancel.',
        'Fixture calibration does not replace this native qualification.',
      ],
    };
  } finally {
    stop();
  }
}

export async function qualifyAll(repoRoot: string): Promise<QualificationPacket[]> {
  const packets = [
    await qualifyClaude(repoRoot),
    await qualifyCodex(repoRoot),
    await qualifyGemini(repoRoot),
    await qualifyAcyclic(repoRoot),
  ];
  writePacket(repoRoot, 'claude.json', packets[0]!);
  writePacket(repoRoot, 'codex.json', packets[1]!);
  writePacket(repoRoot, 'gemini-cli.json', packets[2]!);
  writePacket(repoRoot, 'acyclic.json', packets[3]!);
  return packets;
}

export interface GeminiSwarmQualifyOptions {
  readonly repoRoot: string;
  /** Default: the pinned resolution order of `resolveGeminiBinary`. */
  readonly geminiBin?: string;
  readonly probeDelayMs?: number;
  readonly timeoutMs?: number;
}

interface ScriptedHostRun {
  readonly stdout: string;
  readonly intervals: ProbeInterval[];
  readonly requests: { agent: string; tools: string[] }[];
  readonly parentResponses: { name: string; output: string }[][];
  readonly policyFailures: readonly string[];
  readonly exitCode: number | null;
}

export function tsxEntry(repoRoot: string, rel: string): string[] {
  return [
    process.execPath,
    path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs'),
    path.join(repoRoot, 'packages/reliability-bench/src', rel),
  ];
}

async function runScriptedGemini(
  opts: GeminiSwarmQualifyOptions,
  binary: string,
  policy: ScriptedGeminiPolicy,
  setup: (home: string, probe: (agent: string) => AgentMcpServer) => void,
): Promise<ScriptedHostRun> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fd-qualify-')));
  const home = path.join(root, 'home');
  const work = path.join(root, 'work');
  const log = path.join(root, 'probe.jsonl');
  fs.mkdirSync(path.join(home, '.gemini', 'agents'), { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  const entry = tsxEntry(opts.repoRoot, 'swarm/qualifyProbeServerMain.ts');
  const probe = (agent: string): AgentMcpServer => ({
    command: entry[0] ?? process.execPath,
    args: [...entry.slice(1), agent, log, String(opts.probeDelayMs ?? 800)],
  });
  setup(home, probe);
  const requests: { agent: string; tools: string[] }[] = [];
  const parentResponses: { name: string; output: string }[][] = [];
  const server = new ScriptedGeminiServer(async (req) => {
    const reply = await policy(req);
    requests.push({ agent: reply.agent, tools: [...req.toolNames] });
    if (reply.agent === 'parent') parentResponses.push(lastFunctionResponses(req.contents));
    return reply;
  });
  const baseUrl = await server.start();
  try {
    const run = await runGeminiProcess({
      binary,
      prompt: 'Fleet Doctor qualification run.',
      model: 'scripted-qualification',
      cwd: work,
      home,
      baseUrl,
      timeoutMs: opts.timeoutMs ?? 120_000,
    });
    return {
      stdout: run.stdout,
      intervals: fs.existsSync(log) ? parseProbeLog(fs.readFileSync(log, 'utf8')) : [],
      requests,
      parentResponses,
      policyFailures: server.policyFailures(),
      exitCode: run.exitCode,
    };
  } finally {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function toolUses(stdout: string, name: string): number {
  return stdout
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => {
      try {
        return JSON.parse(l) as { type?: string; tool_name?: string };
      } catch {
        return {};
      }
    })
    .filter((e) => e.type === 'tool_use' && e.tool_name === name).length;
}

async function requireGemini(opts: GeminiSwarmQualifyOptions): Promise<GeminiBinaryInfo> {
  const binary = await resolveGeminiBinary(opts.geminiBin, opts.repoRoot);
  if (binary === null) throw new Error('missing host: gemini');
  return binary;
}

/** D2: does the host execute several function calls from one model turn concurrently? */
export async function qualifyGeminiParallelCalls(
  opts: GeminiSwarmQualifyOptions,
  calls = 3,
): Promise<ParallelCallsResult> {
  const binary = await requireGemini(opts);
  const run = await runScriptedGemini(
    opts,
    binary.path,
    parallelCallsPolicy(calls),
    (home, probe) =>
      fs.writeFileSync(
        path.join(home, '.gemini', 'settings.json'),
        JSON.stringify({
          security: { auth: { selectedType: 'gemini-api-key' } },
          privacy: { usageStatisticsEnabled: false },
          tools: { exclude: EXCLUDED_BUILTIN_CLASSES },
          mcpServers: { [QUALIFY_SERVER_KEY]: { ...probe('parent'), trust: true } },
        }),
      ),
  );
  if (run.policyFailures.length > 0) throw new Error(run.policyFailures.join('; '));
  const second = run.parentResponses[1] ?? [];
  return parallelVerdict(calls, run.intervals, second.filter((r) => r.name === PROBE_TOOL).length);
}

/** D4: does one parent turn of k `invoke_agent` calls run k isolated native children? */
export async function qualifyGeminiNativeDelegation(
  opts: GeminiSwarmQualifyOptions,
  children: number,
): Promise<DelegationResult> {
  const binary = await requireGemini(opts);
  const run = await runScriptedGemini(
    opts,
    binary.path,
    delegationPolicy(children),
    (home, probe) => {
      fs.writeFileSync(
        path.join(home, '.gemini', 'settings.json'),
        JSON.stringify({
          security: { auth: { selectedType: 'gemini-api-key' } },
          privacy: { usageStatisticsEnabled: false },
          tools: { exclude: EXCLUDED_BUILTIN_CLASSES },
        }),
      );
      for (let i = 0; i < children; i += 1)
        fs.writeFileSync(
          path.join(home, '.gemini', 'agents', `${qualifyChildName(i)}.md`),
          agentDefinitionMarkdown({
            name: qualifyChildName(i),
            description: `Fleet Doctor qualification child ${i + 1}`,
            model: 'scripted-qualification',
            tools: [`mcp_${qualifyChildServerKey(i)}_*`],
            mcpServers: { [qualifyChildServerKey(i)]: probe(qualifyChildName(i)) },
            body: qualifyChildBody(i),
          }),
        );
    },
  );
  if (run.policyFailures.length > 0) throw new Error(run.policyFailures.join('; '));
  return delegationVerdict({
    children,
    invokeAgentCalls: toolUses(run.stdout, 'invoke_agent'),
    requests: run.requests,
    intervals: run.intervals,
    results: run.parentResponses
      .flat()
      .filter((r) => r.name === 'invoke_agent')
      .map((r) => r.output),
  });
}

/** The FD-10 packet: host mechanism on the scripted route, live routes listed as pending. */
export async function qualifyGeminiSwarm(
  opts: GeminiSwarmQualifyOptions,
  liveRoutes: readonly RouteQualification[],
): Promise<SwarmQualificationPacket> {
  for (const r of liveRoutes) assertQualificationModel(r.route.split('/').at(-1) ?? '');
  const binary = await requireGemini(opts);
  const parallel = await qualifyGeminiParallelCalls(opts);
  const delegation: DelegationResult[] = [];
  for (const k of DELEGATION_CHILD_COUNTS)
    delegation.push(await qualifyGeminiNativeDelegation(opts, k));
  const hostOk =
    parallel.verdict === 'concurrent' && delegation.every((d) => d.verdict !== 'not_delegated');
  return {
    schema: SWARM_QUALIFICATION_SCHEMA,
    work_order: 'FD-10',
    host: { name: 'gemini-cli', version: binary.versionText },
    model_route: 'scripted (mock/scriptedGeminiServer.ts)',
    probe_delay_ms: opts.probeDelayMs ?? 800,
    parallel_function_calls: parallel,
    native_delegation: delegation,
    routes: [
      {
        route: 'gemini-cli/scripted',
        kind: 'scripted',
        status: hostOk ? 'qualified' : 'not_qualified',
        note: 'Host mechanism only: the scripted model emits the parallel calls and invoke_agent turns.',
      },
      ...liveRoutes,
    ],
    scope:
      'Qualifies Gemini CLI execution of parallel function calls and native subagents with a scripted model. Whether a live model chooses them is qualified per live route.',
  };
}
