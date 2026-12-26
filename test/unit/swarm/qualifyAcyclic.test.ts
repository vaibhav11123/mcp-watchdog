import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { qualifyAcyclic } from '../../../packages/reliability-bench/src/swarm/qualify';

const temps: string[] = [];
const pids: number[] = [];
const savedBin = process.env.ACYCLIC_BIN;

/** A reparented orphan may stay a zombie when PID 1 does not reap; that is dead. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

afterEach(() => {
  for (const pid of pids.splice(0)) {
    if (alive(pid)) process.kill(pid, 'SIGKILL');
  }
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  if (savedBin === undefined) delete process.env.ACYCLIC_BIN;
  else process.env.ACYCLIC_BIN = savedBin;
});

/**
 * Mirrors the npm package: `acyclic` is a node launcher that runs the native
 * server as its child. The fake server ignores stdin EOF, so it outlives a
 * launcher that is the only process signalled.
 */
function fakeAcyclic(dir: string): { launcher: string; pidFile: string } {
  const pidFile = path.join(dir, 'server.pid');
  const server = path.join(dir, 'server.js');
  fs.writeFileSync(
    server,
    `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  text += chunk;
  let i;
  while ((i = text.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(text.slice(0, i));
    text = text.slice(i + 1);
    if (msg.id === undefined) continue;
    const result = msg.method === 'tools/list' ? { tools: [] } : { serverInfo: { name: 'acyclic' } };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`,
  );
  const launcher = path.join(dir, 'acyclic');
  fs.writeFileSync(
    launcher,
    `#!${process.execPath}
if (process.argv[2] === '--version') { console.log('acyclic 0.1.5'); process.exit(0); }
const r = require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(server)}], { stdio: 'inherit' });
process.exit(r.status === null ? 1 : r.status);
`,
  );
  fs.chmodSync(launcher, 0o755);
  return { launcher, pidFile };
}

describe('qualifyAcyclic', () => {
  it.skipIf(process.platform !== 'linux')(
    'stops the native server behind the npm launcher, not only the launcher',
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qualify-acyclic-'));
      temps.push(dir);
      const { launcher, pidFile } = fakeAcyclic(dir);
      process.env.ACYCLIC_BIN = launcher;

      const packet = await qualifyAcyclic(dir);
      expect(packet.version).toBe('acyclic 0.1.5');
      expect(packet.observedTools).toEqual([]);

      const serverPid = Number(fs.readFileSync(pidFile, 'utf8'));
      pids.push(serverPid);
      const deadline = Date.now() + 2_000;
      while (alive(serverPid) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(alive(serverPid)).toBe(false);
    },
  );
});
