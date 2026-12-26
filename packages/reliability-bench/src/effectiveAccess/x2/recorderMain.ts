/**
 * ea-x2 recorder launcher. A host launches this as an MCP server:
 *
 *   node --import tsx/dist/loader.mjs recorderMain.ts --log-dir <dir> --session <label> -- <server cmd> [args...]
 *
 * It gives every process the host starts its own wire-tap log
 * (`wiretap-<label>-<pid>.jsonl`), writes the process ancestry beside it
 * (`proc-<label>-<pid>.json`) so a connection can be tied to the host process
 * tree, then runs the unchanged ea-w1 passive recorder CLI
 * (`stdio/wireTapProxyMain.ts`) in this process. The label names the config
 * the command came from, never the agent; attribution comes from evidence.
 */

import fs from 'node:fs';
import path from 'node:path';

function procStat(pid: number): { ppid: number; startTicks: string; comm: string } | null {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = raw.lastIndexOf(')');
    const comm = raw.slice(raw.indexOf('(') + 1, close);
    const rest = raw
      .slice(close + 2)
      .trim()
      .split(/\s+/);
    return { ppid: Number(rest[1]), startTicks: rest[19] ?? '', comm };
  } catch {
    return null;
  }
}

function ancestry(): Array<{ pid: number; startTicks: string; comm: string }> {
  const chain: Array<{ pid: number; startTicks: string; comm: string }> = [];
  let pid = process.pid;
  for (let depth = 0; depth < 12 && pid > 1; depth += 1) {
    const stat = procStat(pid);
    if (stat === null) break;
    chain.push({ pid, startTicks: stat.startTicks, comm: stat.comm });
    pid = stat.ppid;
  }
  return chain;
}

const argv = process.argv.slice(2);
const split = argv.indexOf('--');
const own = split >= 0 ? argv.slice(0, split) : argv;
const upstream = split >= 0 ? argv.slice(split + 1) : [];
const flag = (name: string): string | undefined => {
  const index = own.indexOf(name);
  return index >= 0 ? own[index + 1] : undefined;
};
const logDir = flag('--log-dir') ?? process.cwd();
const session = flag('--session') ?? 'unlabelled';
const fileLabel = session.replace(/[^A-Za-z0-9_-]/g, '_');
const logPath = path.join(logDir, `wiretap-${fileLabel}-${process.pid}.jsonl`);

try {
  fs.writeFileSync(
    path.join(logDir, `proc-${fileLabel}-${process.pid}.json`),
    `${JSON.stringify({ session, pid: process.pid, startedAt: new Date().toISOString(), ancestry: ancestry() })}\n`,
  );
} catch {
  // The ancestry file is supporting evidence; forwarding must not depend on it.
}

process.argv = [
  process.argv[0]!,
  process.argv[1]!,
  '--log',
  logPath,
  '--session',
  session,
  '--',
  ...upstream,
];
void import('../../stdio/wireTapProxyMain.js');
