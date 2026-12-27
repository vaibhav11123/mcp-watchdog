/**
 * Starts the demo with signal handling on, starts one synthetic server from its sandbox
 * (as a probe would), then holds until it is signalled or killed.
 *
 *   node --import tsx holdDemo.ts <tmpRoot> <readyFile>
 *
 * Writes { root, pid } to <readyFile> once the server has written its pid file.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import { runDemo } from '../../../../src/demo/runDemo';

const [tmpRoot, readyFile] = process.argv.slice(2);

void runDemo({
  version: '0.0.0-test',
  invocation: 'mcp-watchdog',
  tmpRoot,
  handleSignals: true,
  onStage: async (stage, sandbox) => {
    if (stage !== 'doctor') return;
    const child = spawn(process.execPath, [sandbox.serverScript, 'notes', sandbox.root], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    while (fs.readdirSync(sandbox.pidsDir).length === 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
    fs.writeFileSync(readyFile!, JSON.stringify({ root: sandbox.root, pid: child.pid }));
    await new Promise(() => setInterval(() => {}, 1_000));
  },
});
