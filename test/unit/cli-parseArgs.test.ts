import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../src/cli/main';

describe('cli parseArgs', () => {
  it('parses host cwd and doctor command', () => {
    expect(parseArgs(['--host', 'claude-code', '--cwd', '/tmp', 'doctor'])).toEqual({
      command: 'doctor',
      argv: ['--host', 'claude-code'],
      cwd: path.resolve('/tmp'),
      help: false,
      version: false,
      json: false,
      text: false,
      pretty: false,
    });
  });

  it('parses fix --yes and --full', () => {
    expect(parseArgs(['fix', '--yes', '--full', '--cwd', '/tmp'])).toMatchObject({
      command: 'fix',
      argv: ['--yes'],
      pretty: true,
      cwd: path.resolve('/tmp'),
    });
  });

  it('parses restore --from', () => {
    expect(
      parseArgs(['restore', '--from', '.mcp-watchdog/backups/x.json', '--cwd', '/tmp']),
    ).toMatchObject({
      command: 'restore',
      argv: ['--from', '.mcp-watchdog/backups/x.json'],
      cwd: path.resolve('/tmp'),
    });
  });

  it('leaves the command unset when none is given, and keeps everything after --', () => {
    expect(parseArgs(['--json']).command).toBeUndefined();
    expect(parseArgs(['guard', '--', 'node', '--cwd', 'x']).argv).toEqual([
      '--',
      'node',
      '--cwd',
      'x',
    ]);
  });
});
