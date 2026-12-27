/**
 * The controller side of the tool server. The engine lives in the controller
 * process, next to the connection handles; the stdio tool server the agent's
 * host launches forwards each call here over loopback HTTP with a per-episode
 * bearer token. The token reaches the tool server in a file the controller
 * writes, never in argv or the environment, and is never logged.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { EpisodeController } from '../controller';
import { agentVisibleInventory } from '../manifest';
import type { DiagnosticBackend, DiagnosticEngine } from './engine';

export const DIAGNOSTIC_CONFIG_ENV = 'FD_DIAG_CONFIG';

/** A backend over a running controller. Only the agent-visible inventory leaves the manifest. */
export function backendFromController(ctl: EpisodeController): DiagnosticBackend {
  const inventory = agentVisibleInventory(ctl.manifest);
  const ids = new Set(ctl.connectionIds());
  return {
    episode_id: ctl.manifest.episode_id,
    episodeRoot: ctl.root,
    inventory: () => inventory,
    connection: (id) => (ids.has(id) ? ctl.connection(id) : undefined),
    nowMs: () => ctl.elapsedMs(),
    processRecords: () =>
      ctl.history().flatMap((e) =>
        e.kind === 'process'
          ? [
              {
                seq: e.seq,
                t_ms: e.t_ms,
                connection_id: e.connection_id,
                server_instance_id: e.server_instance_id,
                event: e.event,
              },
            ]
          : [],
      ),
    budgetStop: (reason) => ctl.budgetStop(reason),
  };
}

export interface DiagnosticCallRequest {
  readonly agent_id: string;
  readonly name: string;
  readonly arguments: unknown;
}

export interface DiagnosticCallResponse {
  readonly text: string;
  readonly is_error: boolean;
}

export interface DiagnosticService {
  readonly url: string;
  /** Write the tool server's config (endpoint, token file, agent id) under `dir`. */
  serverConfig(dir: string, agentId: string): { configPath: string };
  close(): Promise<void>;
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Error('request too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function startDiagnosticService(engine: DiagnosticEngine): Promise<DiagnosticService> {
  const token = crypto.randomBytes(32).toString('hex');
  const server = http.createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const auth = req.headers.authorization ?? '';
    if (req.method !== 'POST' || req.url !== '/call') return reply(404, { error: 'not found' });
    if (!auth.startsWith('Bearer ') || !sameToken(auth.slice(7), token))
      return reply(401, { error: 'unauthorized' });
    readBody(req, 1_000_000)
      .then(async (text) => {
        const body = JSON.parse(text) as Partial<DiagnosticCallRequest>;
        if (typeof body.agent_id !== 'string' || typeof body.name !== 'string')
          return reply(400, { error: 'agent_id and name required' });
        const out = await engine.call(body.agent_id, body.name, body.arguments ?? {});
        reply(200, { text: out.text, is_error: out.is_error } satisfies DiagnosticCallResponse);
      })
      .catch((err: unknown) => reply(500, { error: (err as Error).message }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}/call`;
  return {
    url,
    serverConfig(dir, agentId) {
      fs.mkdirSync(dir, { recursive: true });
      const tokenFile = path.join(dir, `diag-token-${agentId}`);
      fs.writeFileSync(tokenFile, token, { mode: 0o600 });
      const configPath = path.join(dir, `diag-server-${agentId}.json`);
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          endpoint: url,
          token_file: tokenFile,
          agent_id: agentId,
        }),
      );
      return { configPath };
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
