/**
 * Minimal Codex app-server JSON-RPC client over stdio.
 * Used to observe MCP catalogs with threadId (thread-bound), not fixture hosts.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import readline from 'node:readline';

export type JsonRpcId = string | number;

function autoAckResult(method: string): unknown {
  if (
    method.includes('requestApproval') ||
    method === 'applyPatchApproval' ||
    method === 'execCommandApproval'
  ) {
    return { decision: 'accept' };
  }
  if (method === 'item/tool/requestUserInput') {
    return { answers: [] };
  }
  if (method === 'mcpServer/elicitation/request') {
    return { action: 'cancel' };
  }
  return {};
}

export interface AppServerMessage {
  jsonrpc?: string;
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class CodexAppServerClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    string,
    { resolve: (v: AppServerMessage) => void; reject: (e: Error) => void }
  >();
  private readonly notifications: AppServerMessage[] = [];
  private nextId = 1;
  private closed = false;
  readonly stderrChunks: string[] = [];

  get pid(): number | undefined {
    return this.child.pid;
  }

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c: string) => {
      this.stderrChunks.push(c);
    });
    const rl = readline.createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: AppServerMessage;
      try {
        msg = JSON.parse(trimmed) as AppServerMessage;
      } catch {
        return;
      }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const key = String(msg.id);
        const waiter = this.pending.get(key);
        if (waiter) {
          this.pending.delete(key);
          waiter.resolve(msg);
        }
        return;
      }
      if (msg.method && msg.id !== undefined) {
        // Server→client requests (approvals / elicitation). Auto-accept so
        // catalog observe can proceed without a UI; not a security decision.
        this.write({
          jsonrpc: '2.0',
          id: msg.id,
          result: autoAckResult(msg.method),
        });
        this.notifications.push(msg);
        return;
      }
      if (msg.method) {
        this.notifications.push(msg);
      }
    });
    child.on('exit', () => {
      this.closed = true;
      for (const [, w] of this.pending) {
        w.reject(new Error('codex app-server exited'));
      }
      this.pending.clear();
    });
  }

  static async start(args: {
    codexBin: string;
    env: NodeJS.ProcessEnv;
    extraArgs?: string[];
  }): Promise<CodexAppServerClient> {
    const child = spawn(args.codexBin, [...(args.extraArgs ?? []), 'app-server', '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: args.env,
    });
    return new CodexAppServerClient(child);
  }

  private write(msg: unknown): void {
    if (this.closed) throw new Error('app-server closed');
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  async request(method: string, params?: unknown, timeoutMs = 30_000): Promise<unknown> {
    const id = this.nextId++;
    const key = String(id);
    const payload: AppServerMessage = { jsonrpc: '2.0', id, method, params: params ?? {} };
    const result = new Promise<AppServerMessage>((resolve, reject) => {
      this.pending.set(key, { resolve, reject });
      setTimeout(() => {
        if (this.pending.has(key)) {
          this.pending.delete(key);
          reject(new Error(`timeout waiting for ${method}`));
        }
      }, timeoutMs);
    });
    this.write(payload);
    const msg = await result;
    if (msg.error) {
      throw new Error(`${method}: ${msg.error.message}`);
    }
    return msg.result;
  }

  notify(method: string, params?: unknown): void {
    this.write({ jsonrpc: '2.0', method, params: params ?? null });
  }

  drainNotifications(): AppServerMessage[] {
    return this.notifications.splice(0, this.notifications.length);
  }

  async waitForNotification(
    predicate: (n: AppServerMessage) => boolean,
    timeoutMs = 30_000,
  ): Promise<AppServerMessage> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const idx = this.notifications.findIndex(predicate);
      if (idx >= 0) {
        return this.notifications.splice(idx, 1)[0]!;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('timeout waiting for notification');
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.child.stdin.end();
    this.child.kill('SIGTERM');
  }
}
