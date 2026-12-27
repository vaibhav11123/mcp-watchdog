import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ARM_RUN_FILES,
  createNativeSwarmDriver,
  createStaticWorkersDriver,
  nativeSwarmPolicy,
  runArmEpisode,
  scriptedStep,
} from '../../../packages/reliability-bench/src/fleetDoctor/arms';
import { geminiModelPort } from '../../../packages/reliability-bench/src/fleetDoctor/arms/geminiModel';
import { D4_SCRIPTED_HOST_MODEL } from '../../../packages/reliability-bench/src/fleetDoctor/arms/nativeSwarm';
import {
  ScriptedGeminiServer,
  allFunctionResponses,
  type ScriptedGeminiPolicy,
} from '../../../packages/reliability-bench/src/mock/scriptedGeminiServer';
import {
  delegationPolicy,
  parallelCallsPolicy,
} from '../../../packages/reliability-bench/src/swarm/qualifyGemini';
import {
  qualifyLiveDelegation,
  qualifyLiveParallelCalls,
  type LiveQualifyRoute,
} from '../../../packages/reliability-bench/src/swarm/qualifyLive';
import { smallManifest } from './smallManifest';

const REPO = path.resolve(__dirname, '../../..');
const GEMINI_PIN = path.join(REPO, '.tools/gemini-pin/node_modules/.bin/gemini');
const hasGemini = Boolean(process.env.GEMINI_BIN) || fs.existsSync(GEMINI_PIN);
const TEST_KEY = 'fd-test-key-not-a-secret-0123';

const readJsonl = (file: string) =>
  fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);

/** The scripted diagnoser behind the Gemini wire, as D3 workers and synthesis see it. */
const d3WirePolicy: ScriptedGeminiPolicy = (req) => {
  let last = -1;
  req.contents.forEach((c, i) => {
    if (c.role === 'user' && (c.parts ?? []).some((p) => typeof p.text === 'string')) last = i;
  });
  const prompt = (req.contents[last]?.parts ?? []).map((p) => p.text ?? '').join('');
  const results = allFunctionResponses(req.contents.slice(last + 1)).map((r) => ({
    name: r.name,
    text: r.output,
  }));
  const role = prompt.includes('Workers investigated fixed parts') ? 'synthesis' : 'worker';
  const step = scriptedStep(role, prompt, results);
  return step.calls.length > 0
    ? { agent: role, calls: step.calls.map((c) => ({ name: c.name, args: c.args })) }
    : { agent: role, text: step.text ?? '' };
};

async function withServer<T>(
  policy: ScriptedGeminiPolicy,
  fn: (url: string) => Promise<T>,
): Promise<T> {
  const server = new ScriptedGeminiServer(policy);
  try {
    return await fn(await server.start());
  } finally {
    await server.close();
  }
}

describe('live model paths over the Gemini wire (local scripted upstream, no network)', () => {
  it('D3 workers and synthesis run on the Gemini ModelPort, oracle-scored', async () => {
    await withServer(d3WirePolicy, async (url) => {
      const driver = createStaticWorkersDriver({
        workers: 2,
        model: geminiModelPort({ baseUrl: url, model: 'scripted-wire', tier: 'scripted' }),
      });
      const result = await runArmEpisode({
        manifest: smallManifest(),
        driver,
        repoRoot: REPO,
        keep: true,
      });
      try {
        expect(result.verdict.predicates.filter((p) => !p.pass)).toEqual([]);
        expect(result.end_to_end_correct).toBe(true);
        expect(result.usage.model).toEqual({ tier: 'scripted', id: 'scripted-wire' });
        expect(Object.keys(result.usage.by_agent).sort()).toEqual([
          'd3-synthesis',
          'd3-worker-1',
          'd3-worker-2',
        ]);
      } finally {
        fs.rmSync(result.runDir!, { recursive: true, force: true });
      }
    });
  }, 120_000);

  it.runIf(hasGemini)(
    'D4 live endpoint: Gemini CLI through the x9 proxy, pinned model, request log without the key',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-d4-live-'));
      const exchangeLog = path.join(dir, 'exchanges.jsonl');
      try {
        await withServer(nativeSwarmPolicy(2), async (url) => {
          const driver = createNativeSwarmDriver({
            repoRoot: REPO,
            children: 2,
            live: {
              model: D4_SCRIPTED_HOST_MODEL,
              upstreamBase: url,
              apiKey: TEST_KEY,
              minIntervalMs: 0,
              requestBudget: 200,
              exchangeLog,
            },
          });
          expect(driver.model).toEqual({ tier: 'live', id: D4_SCRIPTED_HOST_MODEL });
          const result = await runArmEpisode({
            manifest: smallManifest(),
            driver,
            repoRoot: REPO,
            keep: true,
          });
          try {
            expect(result.verdict.predicates.filter((p) => !p.pass)).toEqual([]);
            expect(result.end_to_end_correct).toBe(true);
            expect(Object.keys(result.usage.by_agent).sort()).toEqual([
              'd4-child-1',
              'd4-child-2',
              'd4-parent',
            ]);
            const delegation = readJsonl(path.join(result.runDir!, ARM_RUN_FILES.delegation));
            const count = (a: string) => delegation.filter((e) => e.action === a).length;
            expect([count('assign'), count('complete'), count('merge')]).toEqual([4, 4, 2]);
            const events = readJsonl(path.join(result.runDir!, ARM_RUN_FILES.events));
            const notes = events.filter((e) => e.kind === 'note').map((e) => String(e.detail));
            expect(notes.filter((n) => n.startsWith('child tools isolated'))).toHaveLength(2);
          } finally {
            fs.rmSync(result.runDir!, { recursive: true, force: true });
          }
        });
        const log = fs.readFileSync(exchangeLog, 'utf8');
        expect(log).not.toContain(TEST_KEY);
        const lines = readJsonl(exchangeLog);
        expect(lines.length).toBeGreaterThan(0);
        expect(lines.every((l) => !('requestBody' in l) && !('responseText' in l))).toBe(true);
        expect(lines.filter((l) => l.route === 'upstream').length).toBeGreaterThan(8);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    240_000,
  );

  it.runIf(hasGemini)(
    'live qualification checks run through the proxy, ledger every request, and honour the daily cap',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fd-live-q-'));
      const ledgerFile = path.join(dir, 'ledger.jsonl');
      const opts = { repoRoot: REPO, probeDelayMs: 400 };
      try {
        const route = (url: string, dailyCap = 20): LiveQualifyRoute => ({
          model: 'scripted-qualification',
          upstreamBase: url,
          apiKey: TEST_KEY,
          minIntervalMs: 0,
          ledgerFile,
          dailyCap,
        });
        const parallel = await withServer(parallelCallsPolicy(3), (url) =>
          qualifyLiveParallelCalls(opts, route(url)),
        );
        expect(parallel.status).toBe('ran');
        expect(parallel.result).toMatchObject({
          max_probe_calls_in_one_turn: 3,
          probe_calls_executed: 3,
          max_overlap: 3,
          verdict: 'model_parallel',
        });
        const delegation = await withServer(delegationPolicy(2), (url) =>
          qualifyLiveDelegation(opts, route(url)),
        );
        expect(delegation.result).toMatchObject({
          invoke_agent_per_turn: [2, 0],
          child_tools_isolated: true,
          results_returned: 2,
          verdict: 'delegated_in_one_turn',
        });
        expect(delegation.stopped).toBeNull();
        const ledger = fs.readFileSync(ledgerFile, 'utf8');
        expect(ledger).not.toContain(TEST_KEY);
        const sent = readJsonl(ledgerFile).filter((l) => l.route === 'upstream').length;
        expect(sent).toBe(parallel.requests_sent + delegation.requests_sent);
        const capped = await withServer(parallelCallsPolicy(3), (url) =>
          qualifyLiveParallelCalls(opts, route(url, sent)),
        );
        expect(capped).toMatchObject({ status: 'skipped_daily_cap', requests_sent: 0 });
        const tight = await withServer(parallelCallsPolicy(3), (url) =>
          qualifyLiveParallelCalls(opts, route(url, sent + 1)),
        );
        expect(tight).toMatchObject({
          request_budget: 1,
          requests_sent: 1,
          stopped: 'budget_spent',
        });
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    240_000,
  );
});
