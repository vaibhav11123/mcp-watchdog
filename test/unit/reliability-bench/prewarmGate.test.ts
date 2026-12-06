import { describe, expect, it } from 'vitest';
import net from 'node:net';
import { PrewarmGate } from '../../../packages/reliability-bench/src/scenarios/prewarmGate';

function openUpgrade(port: number): Promise<{ socket: net.Socket; response: Promise<string> }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write('GET /v1/responses HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\n\r\n');
      const response = new Promise<string>((done) => {
        let buf = '';
        socket.on('data', (d) => (buf += d.toString('utf8')));
        socket.on('close', () => done(buf));
      });
      resolve({ socket, response });
    });
    socket.on('error', reject);
  });
}

describe('PrewarmGate (loopback only)', () => {
  it('holds an upgrade until fail(), then rejects it and later connects with 401', async () => {
    const gate = new PrewarmGate(Date.now());
    const port = await gate.listen();
    try {
      const first = await openUpgrade(port);
      expect(await gate.waitForUpgrade(2_000)).toBe(true);
      let settled = false;
      void first.response.then(() => (settled = true));
      await new Promise((r) => setTimeout(r, 100));
      expect(settled).toBe(false);

      gate.fail();
      expect(await first.response).toMatch(/^HTTP\/1\.1 401 /);
      expect(await gate.waitForFailClosed(2_000)).toBe(true);

      const second = await openUpgrade(port);
      expect(await second.response).toMatch(/^HTTP\/1\.1 401 /);
      const types = gate.events.map((e) => `${e.conn}:${e.type}`);
      expect(types).toEqual(
        expect.arrayContaining(['1:upgrade_request', '1:fail', '1:closed', '2:rejected']),
      );
    } finally {
      await gate.close();
    }
  });

  it('puts the provider key ahead of every TOML table', () => {
    const toml = PrewarmGate.providerToml(4321);
    expect(toml.topLevel).toBe('model_provider = "watchdog_prewarm_gate"\n');
    expect(toml.table).toContain('base_url = "http://127.0.0.1:4321/v1"');
    expect(toml.table).toContain('requires_openai_auth = false');
  });
});
