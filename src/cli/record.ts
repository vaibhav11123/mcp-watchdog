import * as fs from 'fs';
import * as path from 'path';
import { runWireTapProxyMain } from '../../packages/core/src/wiretap/proxyMain';

export const RECORD_USAGE = `mcp-watchdog record --log <file.jsonl> [--session <label>] -- <server cmd> [args...]

Passive stdio recorder. Configure this as the MCP server in your host: it starts the real
server, forwards every byte unchanged in both directions, and appends one
mcp-watchdog/wire-tap/v1 JSON line per frame, stderr line and lifecycle event to --log.
Env var names are recorded; values never are, and credential-looking values are scrubbed
from frames, stderr and arguments. Diagnose a recording with \`mcp-watchdog investigate\`.
`;

export interface RecordArgs {
  log: string | null;
  session: string | null;
  command: string | null;
  args: string[];
  help: boolean;
}

/** Validates `record` arguments. The proxy itself parses them again; this only rejects early, on stderr. */
export function parseRecordArgs(argv: readonly string[]): RecordArgs {
  const out: RecordArgs = { log: null, session: null, command: null, args: [], help: false };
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
    else if (a === '--session') out.session = argv[++i] ?? null;
    else if (a === '--cwd') i++;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (out.help) return out;
  if (!out.log) throw new Error('record needs --log <file.jsonl>');
  if (!out.command) throw new Error('record needs the server command after --');
  return out;
}

/** The proxy's own argv: everything after `record`, with --log made absolute. */
export function proxyArgv(parsed: RecordArgs, cwd: string): string[] {
  const out = ['--log', path.resolve(cwd, parsed.log!)];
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
