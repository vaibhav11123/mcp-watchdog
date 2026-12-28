import { spawn, type ChildProcess } from 'child_process';
import * as os from 'os';
import * as vscode from 'vscode';
import { resolveCliEntryPath, resolveNodeForGuard } from './catalogGuardHost';

export const DEMO_TIMEOUT_MS = 120_000;

export interface DemoRunResult {
  readonly exitCode: number | null;
  readonly text: string;
  readonly cancelled: boolean;
}

/**
 * Runs `mcp-watchdog demo` from the bundled dist/cli.js and shows its text output in
 * its own output channel. The CLI owns the sandbox and its cleanup; this only starts
 * it, and interrupts it on Cancel or when the extension stops.
 */
export class DemoHost implements vscode.Disposable {
  private channel: vscode.OutputChannel | undefined;
  private running: ChildProcess | undefined;

  constructor(private readonly extensionPath: string) {}

  private output(): vscode.OutputChannel {
    this.channel ??= vscode.window.createOutputChannel('MCP Watchdog Demo');
    return this.channel;
  }

  async run(): Promise<DemoRunResult | undefined> {
    if (this.running) {
      this.output().show(true);
      return undefined;
    }
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'MCP Watchdog demo: simulation on synthetic servers',
        cancellable: true,
      },
      (_progress, token) => this.exec(token),
    );
    const channel = this.output();
    channel.clear();
    channel.append(result.text || 'The demo printed nothing.\n');
    channel.show(true);
    const firstLine = result.text.split('\n')[0]?.trim() ?? '';
    if (result.cancelled) {
      void vscode.window.showInformationMessage(
        'MCP Watchdog demo cancelled. It stopped its synthetic servers and removed its temporary files.',
      );
    } else if (result.exitCode === 0) {
      void vscode.window.showInformationMessage(firstLine);
    } else {
      void vscode.window.showWarningMessage(
        `MCP Watchdog demo did not finish cleanly${firstLine ? `: ${firstLine}` : '.'}`,
      );
    }
    return result;
  }

  private exec(token: vscode.CancellationToken): Promise<DemoRunResult> {
    const node = resolveNodeForGuard();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MCP_WATCHDOG_INVOCATION: 'npx mcp-watchdog',
      ...(node.needsElectronAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    };
    return new Promise((resolve) => {
      const child = spawn(
        node.command,
        [resolveCliEntryPath(this.extensionPath), 'demo', '--text'],
        { cwd: os.tmpdir(), env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      this.running = child;
      let stdout = '';
      let stderr = '';
      let cancelled = false;
      child.stdout!.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
      child.stderr!.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
      const stop = () => {
        child.kill('SIGINT');
        setTimeout(() => child.kill('SIGKILL'), 5_000).unref();
      };
      const timer = setTimeout(stop, DEMO_TIMEOUT_MS);
      const sub = token.onCancellationRequested(() => {
        cancelled = true;
        stop();
      });
      let done = false;
      const finish = (exitCode: number | null, extra = '') => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sub.dispose();
        this.running = undefined;
        resolve({ exitCode, text: `${stdout}${stderr}${extra}`, cancelled });
      };
      child.on('error', (err) => finish(null, `Could not start the demo: ${err.message}\n`));
      child.on('close', (code) => finish(code));
    });
  }

  dispose(): void {
    this.running?.kill('SIGINT');
    this.channel?.dispose();
  }
}
