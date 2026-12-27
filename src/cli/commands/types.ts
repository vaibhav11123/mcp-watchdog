import type { CliDocument } from '../contract';

export type OutputMode = 'json' | 'text';

/** Everything a command touches outside its arguments; tests swap these out. */
export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly stdoutIsTTY: boolean;
  readonly stdinIsTTY: boolean;
  /** Asks one question on the terminal and resolves with the typed line. */
  readonly ask: (question: string) => Promise<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string;
  readonly now: () => Date;
  /** Where the user ran the command, for deciding whether `next` commands need --cwd. */
  readonly processCwd: string;
}

export interface CommandContext {
  /** Arguments after the command word, with global options removed. */
  readonly argv: readonly string[];
  /** The full argv as given, for commands that parse it themselves (guard). */
  readonly rawArgv: readonly string[];
  readonly cwd: string;
  readonly mode: OutputMode;
  readonly pretty: boolean;
  /** Prefix for runnable `next` commands: `mcp-watchdog`, `npx mcp-watchdog`, `node bin/…`. */
  readonly invocation: string;
  readonly version: string;
  readonly io: CliIo;
  /** True when Watchdog may ask questions: text output on an interactive terminal. */
  readonly interactive: boolean;
  /** Builds a pasteable command line: prefix, words, and --cwd when needed. */
  readonly cmd: (...words: string[]) => string;
}

export interface CommandResult {
  readonly exitCode: number;
  /** Omitted only by commands that own stdout themselves (stdio proxies). */
  readonly document?: CliDocument;
  /** Extra human-readable detail, printed after the envelope in text mode. */
  readonly details?: string;
}

/**
 * One CLI command. To add a command: create `src/cli/commands/<name>.ts`
 * exporting a CliCommand, and add it to COMMANDS in `./index.ts`.
 */
export interface CliCommand {
  readonly name: string;
  /** One line for top-level --help. */
  readonly summary: string;
  /** Full text for `<name> --help`. Use `$0` where the invocation prefix goes. */
  readonly usage: string;
  /** Options of this command that take a value, so the dispatcher can skip their values. */
  readonly valueFlags?: readonly string[];
  /** Stdio proxy (guard, record): stdout is the MCP channel, so no document is printed. */
  readonly proxy?: boolean;
  /** Hidden from top-level --help (aliases). */
  readonly hidden?: boolean;
  run(ctx: CommandContext): Promise<CommandResult>;
}
