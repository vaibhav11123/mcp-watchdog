import { describe, expect, it } from 'vitest';
import { registeredCommandsFromBundle } from '../../../scripts/capabilities';

describe('bundled command registration facts', () => {
  it('counts literal and unambiguous constant arguments but not mentions', () => {
    expect(
      registeredCommandsFromBundle(`
      var DEMO_COMMAND = "mcpWatchdog.openDemo";
      vscode.commands.registerCommand(DEMO_COMMAND, run);
      vscode.commands.registerCommand("mcpWatchdog.status", run);
      vscode.commands.executeCommand("mcpWatchdog.notRegistered");
      // vscode.commands.registerCommand("mcpWatchdog.comment", run);
      vscode.commands.registerCommand(getDynamicId(), run);
    `),
    ).toEqual(['mcpWatchdog.openDemo', 'mcpWatchdog.status']);
  });
});
