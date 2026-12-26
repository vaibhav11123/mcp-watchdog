/**
 * Minimal read-only Codex catalog observability experiment.
 *
 * Goal: establish what app-server exposes for "tools presented for a thread",
 * with evidence linking observations to the raced MCP server — NOT claim CAT-02.
 *
 * Protocol (no race barriers):
 *   1. start app-server + ephemeral thread + controllable aggregator (alpha,beta)
 *   2. observe mcpServerStatus/list(+threadId) BEFORE mutate
 *   3. mcpServer/tool/call bench_register_gamma (adds gamma + list_changed)
 *   4. observe status AFTER mutate
 *   5. try config/mcpServer/reload + status again
 *   6. inventory other APIs (diagnostics); record exact limitation for model tool dump
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexAppServerClient } from '../adapters/codexAppServer';
import { buildCodexAppServerExtraArgs, resolveCodexBinary } from '../adapters/codex';
import { childEnv } from '../hygiene/childEnv';

const SERVER_NAME = 'watchdog_obs';

export interface CatalogSnapshot {
  label: string;
  atIso: string;
  toolNames: string[];
  raw: unknown;
  error: string | null;
}

export interface CodexCatalogObserveReport {
  experiment: 'codex-catalog-observe-v1';
  codex: { path: string; versionText: string };
  threadId: string | null;
  serverName: string;
  snapshots: CatalogSnapshot[];
  mutateResult: string | null;
  reloadAttempt: { ok: boolean; error: string | null };
  gammaCallableAfter: boolean | null;
  notificationsSeen: string[];
  apiInventory: {
    method: string;
    role: string;
    modelFacingProof: 'none' | 'proxy' | 'partial' | 'direct';
    notes: string;
  }[];
  conclusion: {
    canObserveThreadScopedStatusCatalog: boolean;
    statusRefreshedAfterListChanged: boolean | null;
    canDumpModelInitialToolList: boolean;
    limitation: string;
    nextStep: string;
  };
  stderrTail: string;
}

function toolNamesFromStatus(data: unknown): string[] {
  if (!data || typeof data !== 'object') return [];
  const rows = (data as { data?: unknown }).data;
  if (!Array.isArray(rows)) return [];
  const names = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const tools = (row as { tools?: Record<string, unknown> }).tools;
    if (tools && typeof tools === 'object') {
      for (const k of Object.keys(tools)) names.add(k);
    }
  }
  return [...names].sort();
}

function writeConfig(args: {
  codexHome: string;
  nodeBin: string;
  tsxCli: string;
  aggregatorEntry: string;
  repoRoot: string;
}): void {
  const { codexHome, nodeBin, tsxCli, aggregatorEntry, repoRoot } = args;
  const config = `# Isolated Codex home — observability only
[mcp_servers.${SERVER_NAME}]
command = ${JSON.stringify(nodeBin)}
args = [${JSON.stringify(tsxCli)}, ${JSON.stringify(aggregatorEntry)}]
cwd = ${JSON.stringify(repoRoot)}
`;
  fs.writeFileSync(path.join(codexHome, 'config.toml'), config, 'utf8');
}

async function snapshotStatus(
  client: CodexAppServerClient,
  threadId: string,
  label: string,
): Promise<CatalogSnapshot> {
  const atIso = new Date().toISOString();
  try {
    const raw = await client.request(
      'mcpServerStatus/list',
      {
        threadId,
        serverName: SERVER_NAME,
        detail: 'toolsAndAuthOnly',
      },
      60_000,
    );
    return {
      label,
      atIso,
      toolNames: toolNamesFromStatus(raw),
      raw,
      error: null,
    };
  } catch (e) {
    return {
      label,
      atIso,
      toolNames: [],
      raw: null,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function runCodexCatalogObserve(opts?: {
  codexBin?: string;
  repoRoot?: string;
}): Promise<CodexCatalogObserveReport> {
  const repoRoot = opts?.repoRoot ?? process.cwd();
  const preferred =
    opts?.codexBin ||
    process.env.CODEX_BIN ||
    path.join(repoRoot, '.tools/codex-pin/node_modules/@openai/codex/bin/codex.js');
  const binary = await resolveCodexBinary(preferred);
  if (!binary) throw new Error(`Codex binary not found (tried ${preferred})`);

  const aggregatorEntry = path.join(
    repoRoot,
    'packages/reliability-bench/src/stdio/controllableAggregatorMain.ts',
  );
  if (!fs.existsSync(aggregatorEntry)) {
    throw new Error(`missing ${aggregatorEntry}`);
  }
  const nodeBin = process.execPath;
  const tsxCli = path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');

  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'wd-codex-obs-'));
  writeConfig({
    codexHome,
    nodeBin,
    tsxCli,
    aggregatorEntry,
    repoRoot,
  });

  const apiInventory: CodexCatalogObserveReport['apiInventory'] = [
    {
      method: 'mcpServerStatus/list (+threadId)',
      role: 'Thread-scoped MCP inventory / status catalog',
      modelFacingProof: 'proxy',
      notes:
        'Schema: with threadId, reuse that thread MCP connection. Not proven identical to the model initial tool list (ToolExposureSurface=direct).',
    },
    {
      method: 'mcpServer/tool/call',
      role: 'Invoke tool on thread-bound MCP connection',
      modelFacingProof: 'partial',
      notes:
        'Proves server-side tool presence/callability for that thread; does not dump the model prompt tool array.',
    },
    {
      method: 'config/mcpServer/reload',
      role: 'Reload MCP server config',
      modelFacingProof: 'none',
      notes: 'May refresh connections; not a model-tool dump.',
    },
    {
      method: 'turn/start + rawResponseItem/completed',
      role: 'Turn execution; ResponseItem.additional_tools may appear mid-turn',
      modelFacingProof: 'partial',
      notes:
        'App-server schema has additional_tools ResponseItem but no ClientRequest to list the initial model tool set for a turn without starting inference.',
    },
    {
      method: '(absent) thread/*/tools or turn/*/tools',
      role: 'Hypothetical direct model-facing catalog dump',
      modelFacingProof: 'none',
      notes:
        'Not present in codex 0.174.0 app-server ClientRequest surface (generated schema + binary method list).',
    },
  ];

  let client: CodexAppServerClient | null = null;
  const snapshots: CatalogSnapshot[] = [];
  let threadId: string | null = null;
  let mutateResult: string | null = null;
  let reloadAttempt = { ok: false, error: null as string | null };
  let gammaCallableAfter: boolean | null = null;
  const notificationsSeen: string[] = [];
  let stderrTail = '';

  try {
    client = await CodexAppServerClient.start({
      codexBin: binary.path,
      env: childEnv({ extra: { CODEX_HOME: codexHome, NO_COLOR: '1' } }),
      extraArgs: await buildCodexAppServerExtraArgs(binary.path),
    });

    await client.request('initialize', {
      clientInfo: {
        name: 'mcp-watchdog-catalog-observe',
        title: 'MCP Watchdog catalog observe',
        version: '0.1.0',
      },
      capabilities: { experimentalApi: true },
    });
    client.notify('initialized', {});

    const started = (await client.request('thread/start', {
      cwd: repoRoot,
      ephemeral: true,
    })) as { thread?: { id?: string } };
    threadId = started?.thread?.id ?? null;
    if (!threadId) throw new Error('thread/start returned no thread.id');

    try {
      await client.waitForNotification((n) => {
        if (n.method) notificationsSeen.push(n.method);
        return (
          n.method === 'mcpServer/startupStatus/updated' &&
          Boolean(
            n.params &&
            typeof n.params === 'object' &&
            (n.params as { name?: string; status?: string }).name === SERVER_NAME &&
            (n.params as { status?: string }).status === 'ready',
          )
        );
      }, 60_000);
    } catch {
      /* continue — status/list may still work */
    }

    // Establish thread MCP connection.
    await client.request(
      'mcpServer/tool/call',
      { threadId, server: SERVER_NAME, tool: 'alpha', arguments: {} },
      60_000,
    );

    snapshots.push(await snapshotStatus(client, threadId, 'before_mutate'));

    const mutate = (await client.request(
      'mcpServer/tool/call',
      {
        threadId,
        server: SERVER_NAME,
        tool: 'bench_register_gamma',
        arguments: {},
      },
      60_000,
    )) as { content?: Array<{ text?: string }> };
    mutateResult = mutate?.content?.map((c) => c.text ?? '').join('') || JSON.stringify(mutate);

    // Brief settle for list_changed handling (not a race barrier — observe only).
    await new Promise((r) => setTimeout(r, 500));
    for (const n of client.drainNotifications()) {
      if (n.method) notificationsSeen.push(n.method);
    }

    snapshots.push(await snapshotStatus(client, threadId, 'after_mutate'));

    try {
      await client.request('config/mcpServer/reload', null, 60_000);
      reloadAttempt = { ok: true, error: null };
    } catch (e) {
      reloadAttempt = {
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      };
    }
    await new Promise((r) => setTimeout(r, 500));
    snapshots.push(await snapshotStatus(client, threadId, 'after_reload'));

    try {
      await client.request(
        'mcpServer/tool/call',
        { threadId, server: SERVER_NAME, tool: 'gamma', arguments: {} },
        30_000,
      );
      gammaCallableAfter = true;
    } catch {
      gammaCallableAfter = false;
    }

    for (const n of client.drainNotifications()) {
      if (n.method) notificationsSeen.push(n.method);
    }
  } finally {
    stderrTail = client?.stderrChunks.join('').slice(-4000) ?? '';
    await client?.close();
    try {
      fs.rmSync(codexHome, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  const before = snapshots.find((s) => s.label === 'before_mutate');
  const after = snapshots.find((s) => s.label === 'after_mutate');
  const canObserve = Boolean(before && before.toolNames.length > 0 && !before.error);
  let statusRefreshedAfterListChanged: boolean | null = null;
  if (canObserve && after && !after.error) {
    statusRefreshedAfterListChanged = after.toolNames.includes('gamma');
  }

  return {
    experiment: 'codex-catalog-observe-v1',
    codex: { path: binary.path, versionText: binary.versionText },
    threadId,
    serverName: SERVER_NAME,
    snapshots: snapshots.map((s) => ({
      ...s,
      // Keep raw in file output via caller; trim huge tool schemas in summary path later if needed.
      raw: s.raw,
    })),
    mutateResult,
    reloadAttempt,
    gammaCallableAfter,
    notificationsSeen: [...new Set(notificationsSeen)],
    apiInventory,
    conclusion: {
      canObserveThreadScopedStatusCatalog: canObserve,
      statusRefreshedAfterListChanged,
      canDumpModelInitialToolList: false,
      limitation:
        "Codex app-server 0.174.0 exposes thread-scoped mcpServerStatus/list (proxy for host/status inventory) and mcpServer/tool/call, but no ClientRequest that returns the model's initial tool list (ToolExposureSurface=direct) for a thread/turn. Model-facing proof requires turn inference capture (additional_tools / provider request) or a source-build adapter.",
      nextStep: statusRefreshedAfterListChanged
        ? 'Status refresh works — proceed to barrier-synchronized Scenario B against status catalog, still labeling model-facing as unproven.'
        : 'Status catalog did not show gamma after list_changed (or observe failed). Keep live CAT-02 INCONCLUSIVE; either enable/verify list_changed path, capture turn-time tool lists, or pursue source-build observe.',
    },
    stderrTail,
  };
}
