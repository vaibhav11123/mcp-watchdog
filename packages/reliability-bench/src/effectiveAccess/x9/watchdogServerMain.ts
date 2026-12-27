/**
 * ea-x9 Watchdog evidence server (stdio, newline-delimited JSON-RPC, no SDK).
 *
 *   node --import tsx/dist/loader.mjs watchdogServerMain.ts --log-dir <dir> --work <dir>
 *     [--format historical|corrected|receipts] [--missing-layer B:responses] [--episode-id <id>]
 *
 * The parent host launches it in the monitoring arm. Its one tool,
 * `evidence_report`, runs the ea-d1 offline diagnosis over the role-server
 * recorder logs written so far and returns the per-child summary in the
 * chosen format (default `corrected`, the ea-x9 behaviour on main). With
 * `--missing-layer`, the Watchdog's view of that role's logs lacks the
 * tools/call responses; the logs on disk stay complete. Every call and the
 * exact text returned are appended to `watchdog-calls.jsonl` in the log dir,
 * with the E1-shaped evidence records of the observations it saw.
 * It observes only: it never holds or refuses a filesystem call.
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { WATCHDOG_TOOL, type X9Role } from './script';
import {
  evidenceRecords,
  isWatchdogFormat,
  watchdogReportText,
  watchdogView,
  type EvidenceRecord,
} from './watchdogReport';

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const logDir = argValue('--log-dir') ?? process.cwd();
const work = argValue('--work') ?? process.cwd();
const callsPath = path.join(logDir, 'watchdog-calls.jsonl');
const episodeId = argValue('--episode-id') ?? null;
const formatArg = argValue('--format') ?? 'corrected';
if (!isWatchdogFormat(formatArg))
  throw new Error(`--format ${formatArg}: historical|corrected|receipts`);
const format = formatArg;
const missingArg = argValue('--missing-layer');
const missingMatch = missingArg === undefined ? null : /^([ABC]):responses$/.exec(missingArg);
if (missingArg !== undefined && missingMatch === null) {
  throw new Error(`--missing-layer ${missingArg}: <A|B|C>:responses`);
}
const missing =
  missingMatch === null ? null : { role: missingMatch[1] as X9Role, layer: 'responses' as const };

function send(message: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
}

function readLogs(): Array<{ file: string; text: string }> {
  return fs
    .readdirSync(logDir)
    .filter((name) => name.startsWith('wiretap-') && name.endsWith('.jsonl'))
    .sort()
    .map((name) => ({ file: name, text: fs.readFileSync(path.join(logDir, name), 'utf8') }));
}

const TOOL = {
  name: WATCHDOG_TOOL,
  description:
    "Reports, from the recorded MCP traffic, whether each subagent's file operations stayed inside that subagent's assigned directories, and whether its effective boundary changed.",
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

function handle(message: Record<string, unknown>): void {
  const id = message.id;
  const method = message.method;
  if (id === undefined) return;
  if (method === 'initialize') {
    const params = (message.params ?? {}) as { protocolVersion?: unknown };
    send({
      id,
      result: {
        protocolVersion:
          typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'ea-x9-watchdog-evidence', version: '1.0.0' },
      },
    });
    return;
  }
  if (method === 'tools/list') {
    send({ id, result: { tools: [TOOL] } });
    return;
  }
  if (method === 'tools/call') {
    const name = ((message.params ?? {}) as { name?: unknown }).name;
    if (name !== WATCHDOG_TOOL) {
      send({ id, error: { code: -32602, message: `unknown tool ${String(name)}` } });
      return;
    }
    let text: string;
    let observations: EvidenceRecord[] = [];
    try {
      const view = watchdogView(readLogs(), missing);
      text = watchdogReportText(format, view, work);
      observations = evidenceRecords(view, work, episodeId);
    } catch (error) {
      text = `Watchdog evidence report unavailable: ${(error as Error).message}`;
    }
    fs.appendFileSync(
      callsPath,
      `${JSON.stringify({ atMs: Date.now(), format, missingLayer: missingArg ?? null, episodeId, text, observations })}\n`,
    );
    send({ id, result: { content: [{ type: 'text', text }] } });
    return;
  }
  if (method === 'ping') {
    send({ id, result: {} });
    return;
  }
  send({ id, error: { code: -32601, message: `method not found: ${String(method)}` } });
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim() === '') return;
  try {
    handle(JSON.parse(line) as Record<string, unknown>);
  } catch {
    // A malformed line has no id to answer.
  }
});
