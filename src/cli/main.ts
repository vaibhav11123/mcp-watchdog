import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
import { scrubCredentials } from '../../packages/core/src/redact/credentials';
import { COMMANDS, DEFAULT_COMMAND, findCommand } from './commands';
import type { CliIo, CommandContext, CommandResult, OutputMode } from './commands/types';
import { EXIT, document } from './contract';
import { UsageError } from './flags';
import { commandLine, invocationPrefix } from './invocation';
import { printResult } from './output';
import { cliVersion } from './version';

export interface GlobalArgs {
  /** The command word; undefined when none was given (then doctor runs). */
  command: string | undefined;
  /** Arguments for the command, global options removed. Everything after `--` is kept. */
  argv: string[];
  cwd: string;
  help: boolean;
  version: boolean;
  json: boolean;
  text: boolean;
  pretty: boolean;
}

const VALUE_FLAGS = new Set(COMMANDS.flatMap((c) => c.valueFlags ?? []));

/**
 * Splits global options from the command's own. The command is the first word
 * that is not an option or an option's value, so `investigate --report report`
 * stays an investigate run.
 */
export function parseArgs(argv: readonly string[], cwd = process.cwd()): GlobalArgs {
  const out: GlobalArgs = {
    command: undefined,
    argv: [],
    cwd,
    help: false,
    version: false,
    json: false,
    text: false,
    pretty: false,
  };
  let commandSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      out.argv.push(...argv.slice(i));
      break;
    }
    if (a === '-h' || a === '--help') out.help = true;
    else if (a === '-v' || a === '--version') out.version = true;
    else if (a === '--json') out.json = true;
    else if (a === '--text') out.text = true;
    else if (a === '--full' || a === '--pretty') out.pretty = true;
    else if (a === '--cwd' || a.startsWith('--cwd=')) {
      const v = a === '--cwd' ? argv[++i] : a.slice('--cwd='.length);
      if (!v || v.startsWith('-')) throw new UsageError('--cwd needs a directory');
      out.cwd = path.resolve(cwd, v);
    } else if (!commandSeen && !a.startsWith('-')) {
      out.command = a;
      commandSeen = true;
    } else {
      out.argv.push(a);
      const next = argv[i + 1];
      if (VALUE_FLAGS.has(a) && next !== undefined && !next.startsWith('-')) {
        out.argv.push(next);
        i++;
      }
    }
  }
  return out;
}

function closest(word: string, options: readonly string[]): string | undefined {
  const dist = (a: string, b: string): number => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [
      i,
      ...Array<number>(b.length).fill(0),
    ]);
    for (let j = 1; j <= b.length; j++) d[0]![j] = j;
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        d[i]![j] = Math.min(
          d[i - 1]![j]! + 1,
          d[i]![j - 1]! + 1,
          d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
        );
      }
    }
    return d[a.length]![b.length]!;
  };
  const best = options
    .map((o) => ({ o, d: dist(word.toLowerCase(), o) }))
    .sort((x, y) => x.d - y.d)[0];
  return best && best.d <= 2 ? best.o : undefined;
}

export function topLevelUsage(invocation: string, version: string): string {
  const shown = COMMANDS.filter((c) => !c.hidden);
  const width = Math.max(...shown.map((c) => c.name.length)) + 2;
  return `mcp-watchdog ${version}: checks the MCP servers your tools are configured to use

Usage: ${invocation} [command] [options]

Commands
${shown.map((c) => `  ${c.name.padEnd(width)}${c.summary}`).join('\n')}

Options
  --json            Machine output, schema mcp-watchdog/cli/v1 (default when piped)
  --text            Human output (default on a terminal)
  --full, --pretty  Indented JSON, never shortened
  --cwd <dir>       Project directory (default: the current directory)
  -h, --help        Help; ${invocation} <command> --help for one command
  -v, --version     Print the version

Starting a server needs approval: on a terminal Watchdog asks; otherwise pass
--approve <name,...|all>, or it lists what it would start and exits 4.

Exit codes
  0  ok: no failing finding
  1  a check failed, or a fix did not verify
  2  usage or input error
  3  guard refused the upstream server (--strict-tools-only)
  4  approval needed: nothing was started or changed

Contract: https://github.com/vaibhav11123/mcp-watchdog/blob/main/docs/cli/contract.md
`;
}

function askLine(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    let answered = false;
    rl.on('close', () => {
      if (!answered) resolve('');
    });
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(answer);
    });
  });
}

function defaultIo(): CliIo {
  return {
    stdout: (t) => void process.stdout.write(t),
    stderr: (t) => void process.stderr.write(t),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    stdinIsTTY: Boolean(process.stdin.isTTY),
    ask: askLine,
    env: process.env,
    home: os.homedir(),
    now: () => new Date(),
    processCwd: process.cwd(),
  };
}

function failureResult(ctx: CommandContext, command: string, err: unknown): CommandResult {
  if (err instanceof UsageError) {
    const next = err.fix.next
      ? ctx.cmd(...err.fix.next)
      : `${ctx.invocation} ${err.fix.helpFor ? `${err.fix.helpFor} ` : ''}--help`;
    const doc = document(
      {
        command,
        version: ctx.version,
        now: ctx.io.now(),
        outcome: 'usage_error',
        summary: err.message,
        checked: 'Nothing: the command did not run.',
        nextAction: {
          description: err.fix.next ? 'Run it like this.' : 'See the options for this command.',
          command: next,
          requiresApproval: false,
        },
      },
      { command, message: err.message },
    );
    return { exitCode: doc.exitCode, document: doc };
  }
  const message = scrubCredentials(err instanceof Error ? err.message : String(err));
  const doc = document(
    {
      command,
      version: ctx.version,
      now: ctx.io.now(),
      outcome: 'error',
      summary: `Watchdog stopped on an unexpected error: ${message}`,
      checked: 'The command did not finish.',
      nextAction: {
        description:
          'Run it again with --json --full and open an issue with the output (it never holds env or header values).',
        command: 'https://github.com/vaibhav11123/mcp-watchdog/issues',
        requiresApproval: false,
      },
    },
    { command, message },
  );
  return { exitCode: doc.exitCode, document: doc };
}

/** Runs one CLI invocation and returns its exit code. `io` replaces the process's streams in tests. */
export async function runCli(argv: readonly string[], io: Partial<CliIo> = {}): Promise<number> {
  const env: CliIo = { ...defaultIo(), ...io };
  const version = cliVersion();
  const invocation = invocationPrefix(process.argv[1], env.processCwd, env.env);
  const makeCtx = (
    args: Pick<GlobalArgs, 'argv' | 'cwd' | 'pretty'>,
    mode: OutputMode,
  ): CommandContext => ({
    argv: args.argv,
    rawArgv: argv,
    cwd: args.cwd,
    mode,
    pretty: args.pretty,
    invocation,
    version,
    io: env,
    interactive: mode === 'text' && env.stdinIsTTY && env.stdoutIsTTY,
    cmd: (...words) => commandLine(invocation, words, args.cwd, env.processCwd),
  });

  let args: GlobalArgs;
  try {
    args = parseArgs(argv, env.processCwd);
  } catch (err) {
    const mode: OutputMode = argv.includes('--json') || !env.stdoutIsTTY ? 'json' : 'text';
    const ctx = makeCtx({ argv: [], cwd: env.processCwd, pretty: false }, mode);
    const result = failureResult(ctx, 'mcp-watchdog', err);
    printResult(ctx, result);
    return result.exitCode;
  }
  const mode: OutputMode = args.json
    ? 'json'
    : args.text
      ? 'text'
      : env.stdoutIsTTY
        ? 'text'
        : 'json';
  const ctx = makeCtx(args, mode);

  if (args.version) {
    if (args.json) {
      const doc = document(
        {
          command: 'version',
          version,
          now: env.now(),
          outcome: 'ok',
          summary: `mcp-watchdog ${version}`,
          checked: 'This installation.',
        },
        { node: process.version, platform: process.platform, arch: process.arch },
      );
      printResult(ctx, { exitCode: 0, document: doc });
    } else {
      env.stdout(`mcp-watchdog ${version}\n`);
    }
    return EXIT.ok;
  }

  let name = args.command;
  let help = args.help;
  if (name === 'help') {
    help = true;
    name = args.argv.find((a) => !a.startsWith('-'));
  }
  if (help && !name) {
    env.stdout(topLevelUsage(invocation, version));
    return EXIT.ok;
  }
  name ??= DEFAULT_COMMAND;
  const command = findCommand(name);
  if (help) {
    env.stdout(
      command ? command.usage.replace(/\$0/g, invocation) : topLevelUsage(invocation, version),
    );
    return EXIT.ok;
  }
  if (!command) {
    const suggestion = closest(
      name,
      COMMANDS.map((c) => c.name),
    );
    const result = failureResult(
      ctx,
      name,
      new UsageError(
        `unknown command ${name}${suggestion ? ` (did you mean ${suggestion}?)` : ''}`,
        suggestion ? { next: [suggestion] } : {},
      ),
    );
    printResult(ctx, result);
    return result.exitCode;
  }

  if (command.proxy) {
    try {
      return (await command.run(ctx)).exitCode;
    } catch (err) {
      env.stderr(
        `mcp-watchdog ${command.name}: ${scrubCredentials(String((err as Error)?.message ?? err))}\n`,
      );
      return EXIT.usage;
    }
  }

  let result: CommandResult;
  try {
    result = await command.run(ctx);
  } catch (err) {
    result = failureResult(ctx, command.name, err);
  }
  printResult(ctx, result);
  return result.exitCode;
}

async function main(): Promise<void> {
  const code = await runCli(process.argv.slice(2));
  // Exit only after stdout drains: a piped document must not be cut short.
  process.stdout.write('', () => process.exit(code));
}

/** Avoid running when Vitest (or other importers) load parseArgs/runCli. */
const invokedAsCli = (() => {
  const entry = process.argv[1]?.replace(/\\/g, '/') ?? '';
  return /(?:cli\/main\.(?:ts|js)|[/]cli\.js|mcp-watchdog(?:\.mjs)?)$/.test(entry);
})();

if (invokedAsCli) {
  void main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(EXIT.usage);
  });
}
