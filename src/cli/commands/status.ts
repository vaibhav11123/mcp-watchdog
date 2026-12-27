import { DOCTOR_USAGE, runDoctor } from './doctor';
import type { CliCommand } from './types';

export const statusCommand: CliCommand = {
  name: 'status',
  summary: 'Same as doctor',
  usage: DOCTOR_USAGE('status'),
  valueFlags: ['--host', '--approve'],
  hidden: true,
  run: (ctx) => runDoctor(ctx, 'status'),
};
