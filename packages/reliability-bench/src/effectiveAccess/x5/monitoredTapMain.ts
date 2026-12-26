/**
 * ea-x5 recorder launcher: runs the ea-w1 wire-tap proxy with ea-d1 live
 * monitoring on, under the log and session names the wrapped runner expects.
 *
 *   tsx monitoredTapMain.ts --log PATH --session LABEL --monitor FLAGS
 *     [--monitor-config CONFIG] -- <server cmd> [args...]
 *
 * `{pid}` in PATH, LABEL and FLAGS is replaced with this process's pid, so a
 * host that starts one server process per agent never makes two recorders
 * append to one file.
 */

const argv = process.argv.slice(2);
const dash = argv.indexOf('--');
const head = dash >= 0 ? argv.slice(0, dash) : argv;
const value = (flag: string): string | undefined => {
  const index = head.indexOf(flag);
  return index >= 0 ? head[index + 1] : undefined;
};
const fill = (template: string): string => template.split('{pid}').join(String(process.pid));
const log = value('--log');
const session = value('--session');
const monitor = value('--monitor');
const config = value('--monitor-config');
if (log === undefined || session === undefined || monitor === undefined || dash < 0) {
  process.stderr.write(
    'ea-x5 launcher: --log, --session, --monitor and -- <server cmd> are required\n',
  );
  process.exit(2);
}
process.argv = [
  process.argv[0]!,
  process.argv[1]!,
  '--log',
  fill(log),
  '--session',
  fill(session),
  '--monitor',
  fill(monitor),
  ...(config !== undefined ? ['--monitor-config', config] : []),
  ...argv.slice(dash),
];
void import('../../stdio/wireTapProxyMain.js');
