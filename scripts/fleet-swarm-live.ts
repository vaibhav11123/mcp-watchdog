#!/usr/bin/env node
/**
 * Fleet Doctor FD-10 live swarm qualification: does a live model, in a real
 * Gemini CLI, choose parallel function calls (D2) and native delegation (D4)?
 * One parallel-call check and one delegation check with two children.
 *
 *   gemini=<key in env> npx tsx scripts/fleet-swarm-live.ts
 *       [--model gemini-3.8-flash] [--checks parallel,delegation]
 *       [--min-interval-ms 13000] [--probe-delay-ms 20000] [--daily-cap 20]
 *
 * Free route only. Every request is paced and budgeted by the x9 model proxy,
 * pinned to the one model, and appended to the request ledger (status lines,
 * no bodies or headers), which also caps requests per Pacific day.
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveGeminiBinary } from '../packages/reliability-bench/src/adapters/geminiCli';
import { assertNoLeaks } from '../packages/reliability-bench/src/effectiveAccess/x9/report';
import { assertQualificationModel } from '../packages/reliability-bench/src/swarm/qualifyGemini';
import {
  LIVE_DAILY_REQUEST_CAP,
  LIVE_QUALIFICATION_SCHEMA,
  liveDelegationPrompt,
  liveParallelPrompt,
  pacificDay,
  qualifyLiveDelegation,
  qualifyLiveParallelCalls,
  type LiveQualificationPacket,
  type LiveQualifyRoute,
} from '../packages/reliability-bench/src/swarm/qualifyLive';

const GEMINI_API = 'https://generativelanguage.googleapis.com';
const OUT_DIR = 'reports/fleet-doctor/swarm-arms';
const LEDGER = `${OUT_DIR}/live-requests.jsonl`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function secret(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`Cloud secret ${name} is not set`);
  return value;
}

function allSecrets(): string[] {
  return ['gemini', 'groq', 'openrouter'].map((n) => process.env[n] ?? '').filter(Boolean);
}

function istStamp(d: Date): string {
  const ist = new Date(d.getTime() + 330 * 60_000);
  return `${ist.toISOString().slice(0, 16).replace('T', ' ')} IST`;
}

export async function main(
  argv = process.argv.slice(2),
  repoRoot = process.cwd(),
): Promise<number> {
  const model = flag(argv, '--model') ?? 'gemini-3.8-flash';
  assertQualificationModel(model);
  const checks = (flag(argv, '--checks') ?? 'parallel,delegation').split(',');
  const minIntervalMs = Number(flag(argv, '--min-interval-ms') ?? 13_000);
  const probeDelayMs = Number(flag(argv, '--probe-delay-ms') ?? 20_000);
  const dailyCap = Math.min(
    LIVE_DAILY_REQUEST_CAP,
    Number(flag(argv, '--daily-cap') ?? LIVE_DAILY_REQUEST_CAP),
  );
  const binary = await resolveGeminiBinary(undefined, repoRoot);
  if (binary === null) throw new Error('missing host: gemini');
  const ledgerFile = path.join(repoRoot, LEDGER);
  const route: LiveQualifyRoute = {
    model,
    upstreamBase: GEMINI_API,
    apiKey: secret('gemini'),
    minIntervalMs,
    ledgerFile,
    dailyCap,
  };
  const opts = { repoRoot, probeDelayMs };
  const started = new Date();
  const parallel = checks.includes('parallel') ? await qualifyLiveParallelCalls(opts, route) : null;
  process.stdout.write(
    `parallel: ${JSON.stringify(parallel?.result?.verdict ?? parallel?.status ?? 'not run')}\n`,
  );
  const delegation = checks.includes('delegation')
    ? await qualifyLiveDelegation(opts, route)
    : null;
  process.stdout.write(
    `delegation: ${JSON.stringify(delegation?.result?.verdict ?? delegation?.status ?? 'not run')}\n`,
  );
  const notRun = <R>(check: 'parallel' | 'delegation') => ({
    check,
    status: 'skipped_daily_cap' as const,
    request_budget: 0,
    requests_sent: 0,
    local_routes: {},
    blocked_models: [],
    stopped: null,
    exit_code: null,
    timed_out: false,
    duration_ms: 0,
    result: null as R | null,
  });
  const packet: LiveQualificationPacket = {
    schema: LIVE_QUALIFICATION_SCHEMA,
    work_order: 'FD-10',
    route: `gemini-cli/${model}`,
    model,
    host: { name: 'gemini-cli', version: binary.versionText.trim() },
    checked_at_ist: istStamp(started),
    pacific_day: pacificDay(started.getTime()),
    min_interval_ms: minIntervalMs,
    probe_delay_ms: probeDelayMs,
    daily_cap: dailyCap,
    prompts: { parallel: liveParallelPrompt(), delegation: liveDelegationPrompt() },
    parallel_function_calls: parallel ?? notRun('parallel'),
    native_delegation: delegation ?? notRun('delegation'),
    requests_sent: (parallel?.requests_sent ?? 0) + (delegation?.requests_sent ?? 0),
  };
  const text = `${JSON.stringify(packet, null, 2)}\n`;
  assertNoLeaks(
    [text, fs.existsSync(ledgerFile) ? fs.readFileSync(ledgerFile, 'utf8') : ''],
    allSecrets(),
  );
  const out = path.join(repoRoot, OUT_DIR, `live-qualification-${model}.json`);
  fs.writeFileSync(out, text);
  process.stdout.write(`${packet.requests_sent} upstream requests; wrote ${out}\n`);
  return 0;
}

if (require.main === module) {
  void main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
