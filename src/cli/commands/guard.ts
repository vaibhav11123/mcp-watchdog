import { guardUsage, runGuardCli } from '../guardCommand';
import type { CliCommand } from './types';

export const guardCommand: CliCommand = {
  name: 'guard',
  summary: 'Catalog Guard stdio proxy (put it in a host MCP config, in front of a server)',
  usage: guardUsage('$0'),
  valueFlags: ['--cwd'],
  proxy: true,
  run: async (ctx) => ({ exitCode: await runGuardCli(ctx.rawArgv) }),
};
