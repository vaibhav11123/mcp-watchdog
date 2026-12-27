import * as fs from 'fs';
import * as path from 'path';
import { runWireTapProxyMain } from '../../packages/core/src/wiretap/proxyMain';

export const RECORD_USAGE = `mcp-watchdog record (--log <file.jsonl> | --log-dir <dir>) [--session <label>] -- <server cmd> [args...]

Passive stdio recorder. Configure this as the MCP server in your host: it starts the real
server, forwards every byte unchanged in both directions, and appends one
mcp-watchdog/wire-tap/v1 JSON line per frame, stderr line and lifecycle event to --log.
--log-dir writes one new file per launch instead, named <session>-<time>-<pid>.jsonl, so
restarts and concurrent launches never share a log.
Env var names are recorded; values never are, and credential-looking values are scrubbed
from frames, stderr and arguments. Diagnose a recording with \`mcp-watchdog investigate\`.
`;

export interface RecordArgs {
  log: string | null;
  logDir: string | null;
  session: string | null;
  command: string | null;
  args: string[];
  help: boolean;
}

/** Validates `record` arguments. The proxy itself parses them again; this only rejects early, on stderr. */
export function parseRecordArgs(argv: readonly string[]): RecordArgs {
  const out: RecordArgs = {
    log: null,
    logDir: null,
    session: null,
    command: null,
    args: [],
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      out.command = argv[i + 1] ?? null;
      out.args = argv.slice(i + 2);
      break;
    }
    if (a === 'record') continue;
    if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--log') out.log = argv[++i] ?? null;
    else if (a === '--log-dir') out.logDir = argv[++i] ?? null;
    else if (a === '--session') out.session = argv[++i] ?? null;
    else if (a === '--cwd') i++;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (out.help) return out;
  if (!out.log === !out.logDir) {
    throw new Error('record needs exactly one of --log <file.jsonl> or --log-dir <dir>');
  }
  if (!out.command) throw new Error('record needs the server command after --');
  return out;
}

/** File name for one launch under --log-dir: sortable by time, unique per process. */
export function launchLogName(session: string | null, now: Date, pid: number): string {
  const label = (session ?? 'session').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64) || 'session';
  return `${label}-${now.toISOString().replace(/[:.]/g, '-')}-${pid}.jsonl`;
}

/** The proxy's own argv: everything after `record`, with the log path made absolute. */
export function proxyArgv(
  parsed: RecordArgs,
  cwd: string,
  now = new Date(),
  pid = process.pid,
): string[] {
  const log = parsed.log
    ? path.resolve(cwd, parsed.log)
    : path.join(path.resolve(cwd, parsed.logDir!), launchLogName(parsed.session, now, pid));
  const out = ['--log', log];
  if (parsed.session) out.push('--session', parsed.session);
  return [...out, '--', parsed.command!, ...parsed.args];
}

/**
 * Starts the recorder for this process and resolves only on a usage error: on
 * success the proxy exits the process with the server's exit code. stdout is
 * the MCP channel, so every message goes to stderr.
 */
export async function runRecordCli(argv: readonly string[], cwd = process.cwd()): Promise<number> {
  let parsed: RecordArgs;
  try {
    parsed = parseRecordArgs(argv);
  } catch (err) {
    process.stderr.write(`mcp-watchdog record: ${(err as Error).message}\n${RECORD_USAGE}`);
    return 2;
  }
  if (parsed.help) {
    process.stderr.write(RECORD_USAGE);
    return 0;
  }
  const proxy = proxyArgv(parsed, cwd);
  fs.mkdirSync(path.dirname(proxy[1]!), { recursive: true });
  runWireTapProxyMain(proxy);
  return new Promise<number>(() => {});
}
