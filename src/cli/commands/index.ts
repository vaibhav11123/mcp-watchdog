import { demoCommand } from './demo';
import { doctorCommand } from './doctor';
import { fixCommand } from './fix';
import { guardCommand } from './guard';
import { investigateCommand } from './investigate';
import { labCommand } from './lab';
import { rateCommand } from './rate';
import { recordCommand } from './record';
import { reportCommand } from './report';
import { restoreCommand } from './restore';
import { statusCommand } from './status';
import type { CliCommand } from './types';

/** Every CLI command, in --help order. Adding a command: one module plus one line here. */
export const COMMANDS: readonly CliCommand[] = [
  doctorCommand,
  statusCommand,
  fixCommand,
  restoreCommand,
  demoCommand,
  investigateCommand,
  reportCommand,
  recordCommand,
  guardCommand,
  labCommand,
  rateCommand,
];

export const DEFAULT_COMMAND = 'doctor';

export function findCommand(name: string): CliCommand | undefined {
  return COMMANDS.find((c) => c.name === name);
}

export type { CliCommand, CliIo, CommandContext, CommandResult, OutputMode } from './types';
