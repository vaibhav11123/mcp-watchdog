/**
 * ea-x7 recorder launcher: runs the ea-w1 wire-tap proxy with a log file named
 * after this process, so a host that starts one server process per agent never
 * makes two recorders append to one log.
 *
 *   tsx tapLauncherMain.ts --log-dir <dir> --tag <config-tag> -- <server cmd> [args...]
 *
 * Writes `<dir>/tap-<tag>-<pid>.jsonl` with session label `<tag>-<pid>`.
 */

import path from 'node:path';

const argv = process.argv.slice(2);
const dash = argv.indexOf('--');
const head = dash >= 0 ? argv.slice(0, dash) : argv;
const value = (flag: string): string | undefined => {
  const index = head.indexOf(flag);
  return index >= 0 ? head[index + 1] : undefined;
};
const logDir = value('--log-dir');
const tag = (value('--tag') ?? 'untagged').replace(/[^A-Za-z0-9_-]/g, '');
if (logDir === undefined || dash < 0) {
  process.stderr.write('tap launcher: --log-dir and -- <server cmd> are required\n');
  process.exit(2);
}
process.argv = [
  process.argv[0]!,
  process.argv[1]!,
  '--log',
  path.join(logDir, `tap-${tag}-${process.pid}.jsonl`),
  '--session',
  `${tag}-${process.pid}`,
  ...argv.slice(dash),
];
void import('../../stdio/wireTapProxyMain.js');
