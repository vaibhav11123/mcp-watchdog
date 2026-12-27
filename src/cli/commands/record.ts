import { RECORD_USAGE, runRecordCli } from '../record';
import type { CliCommand } from './types';

export const recordCommand: CliCommand = {
  name: 'record',
  summary: "Record a host's stdio session with a server (put it in a host MCP config)",
  usage: RECORD_USAGE,
  valueFlags: ['--log', '--log-dir', '--session'],
  proxy: true,
  run: async (ctx) => ({ exitCode: await runRecordCli(ctx.argv, ctx.cwd) }),
};
