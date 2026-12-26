/**
 * ea-x8 arm 5 launcher for the ea-w1 passive recorder. A host launches this
 * as an MCP server:
 *
 *   tsx wireTapLauncherMain.ts --tag <config-tag> --log-dir <dir> -- <server cmd> [args...]
 *
 * It names one log per process (`wiretap-<tag>-<pid>.jsonl`), because a host
 * may launch the same server config more than once, then hands over to the
 * unchanged wire-tap proxy CLI (`../../stdio/wireTapProxyMain.ts`; the `.js` specifier resolves to it under tsx).
 */

import path from 'node:path';

function argValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

const argv = process.argv.slice(2);
const split = argv.indexOf('--');
const own = split >= 0 ? argv.slice(0, split) : argv;
const upstream = split >= 0 ? argv.slice(split + 1) : [];
const tag = (argValue(own, '--tag') ?? 'untagged').replace(/[^A-Za-z0-9-]/g, '');
const logDir = argValue(own, '--log-dir') ?? process.cwd();
const log = path.join(logDir, `wiretap-${tag}-${process.pid}.jsonl`);

process.argv = [
  process.argv[0] ?? process.execPath,
  process.argv[1] ?? '',
  '--log',
  log,
  '--session',
  tag,
  '--',
  ...upstream,
];

void import('../../stdio/wireTapProxyMain.js');
