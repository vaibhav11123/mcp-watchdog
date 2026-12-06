/**
 * Loopback model-provider endpoint for Codex startup prewarm.
 *
 * Codex opens a Responses WebSocket during thread startup. Without model auth
 * that connect fails at a network-dependent moment. This gate accepts the
 * upgrade request and holds it, so the harness decides when (and whether) the
 * prewarm connect fails. Request bodies and headers are never recorded.
 */
import net from 'node:net';
import type { Duplex } from 'node:stream';

export type PrewarmMode = 'natural' | 'hold' | 'fail_during_list2' | 'fail_after_converge';

export const PREWARM_MODES: readonly PrewarmMode[] = [
  'natural',
  'hold',
  'fail_during_list2',
  'fail_after_converge',
];

export interface PrewarmEvent {
  type: 'connect' | 'upgrade_request' | 'fail' | 'rejected' | 'closed';
  atMs: number;
  conn: number;
}

const REJECT = 'HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';

export class PrewarmGate {
  readonly events: PrewarmEvent[] = [];
  private readonly server: net.Server;
  private readonly held = new Map<number, Duplex>();
  private failed = false;
  private nextConn = 1;
  private upgradeWaiters: Array<() => void> = [];
  private closeWaiters: Array<() => void> = [];

  constructor(private readonly t0: number) {
    this.server = net.createServer((socket) => this.accept(socket));
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return (this.server.address() as net.AddressInfo).port;
  }

  /** TOML for config.toml: top-level key first, provider table appended by the caller. */
  static providerToml(port: number): { topLevel: string; table: string } {
    return {
      topLevel: 'model_provider = "watchdog_prewarm_gate"\n',
      table: `
[model_providers.watchdog_prewarm_gate]
name = "watchdog_prewarm_gate"
base_url = "http://127.0.0.1:${port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = true
`,
    };
  }

  get upgradeSeen(): boolean {
    return this.events.some((e) => e.type === 'upgrade_request');
  }

  waitForUpgrade(timeoutMs: number): Promise<boolean> {
    if (this.upgradeSeen) return Promise.resolve(true);
    return this.waitOn(this.upgradeWaiters, timeoutMs, () => this.upgradeSeen);
  }

  /** Reject every held upgrade with 401 and refuse later ones. */
  fail(): void {
    this.failed = true;
    for (const [conn, socket] of this.held) {
      this.record('fail', conn);
      socket.end(REJECT);
    }
    this.held.clear();
  }

  /** Resolves once every connection that saw `fail` has closed. */
  waitForFailClosed(timeoutMs: number): Promise<boolean> {
    const done = (): boolean => {
      const failedConns = this.events.filter((e) => e.type === 'fail').map((e) => e.conn);
      return (
        failedConns.length > 0 &&
        failedConns.every((c) => this.events.some((e) => e.type === 'closed' && e.conn === c))
      );
    };
    if (done()) return Promise.resolve(true);
    return this.waitOn(this.closeWaiters, timeoutMs, done);
  }

  async close(): Promise<void> {
    for (const socket of this.held.values()) socket.destroy();
    this.held.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /**
   * Take an upgrade request that another HTTP server already parsed (for
   * example ModelCaptureServer, which serves the HTTP turns on the same port).
   */
  adopt(socket: Duplex): void {
    const conn = this.track(socket);
    this.onUpgrade(conn, socket);
  }

  private accept(socket: net.Socket): void {
    const conn = this.track(socket);
    socket.once('data', () => this.onUpgrade(conn, socket));
  }

  private track(socket: Duplex): number {
    const conn = this.nextConn++;
    this.record('connect', conn);
    socket.on('error', () => undefined);
    socket.once('close', () => {
      this.held.delete(conn);
      this.record('closed', conn);
      this.flush(this.closeWaiters);
    });
    return conn;
  }

  private onUpgrade(conn: number, socket: Duplex): void {
    this.record('upgrade_request', conn);
    if (this.failed) {
      this.record('rejected', conn);
      socket.end(REJECT);
      return;
    }
    this.held.set(conn, socket);
    this.flush(this.upgradeWaiters);
  }

  private record(type: PrewarmEvent['type'], conn: number): void {
    this.events.push({ type, conn, atMs: Date.now() - this.t0 });
  }

  private flush(waiters: Array<() => void>): void {
    for (const w of waiters.splice(0)) w();
  }

  private waitOn(
    waiters: Array<() => void>,
    timeoutMs: number,
    check: () => boolean,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(check()), timeoutMs);
      const retry = (): void => {
        if (check()) {
          clearTimeout(timer);
          resolve(true);
        } else waiters.push(retry);
      };
      waiters.push(retry);
    });
  }
}
