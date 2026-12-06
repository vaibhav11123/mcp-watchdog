/**
 * Process-based Codex adapter scaffold (MCP-002).
 * Resolves a `codex` binary and reports version pins — Scenario B drive lands next.
 */

import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';

export interface CodexBinaryInfo {
  path: string;
  versionText: string;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function runCapture(
  command: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString('utf8');
    });
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
    child.on('error', () => {
      resolve({ code: 127, stdout, stderr });
    });
  });
}

/** Resolve Codex CLI from PATH or CODEX_BIN. Returns null when unavailable. */
export async function resolveCodexBinary(preferredPath?: string): Promise<CodexBinaryInfo | null> {
  const candidates = [preferredPath, process.env.CODEX_BIN, 'codex'].filter(
    (x): x is string => typeof x === 'string' && x.length > 0,
  );
  for (const path of candidates) {
    if (path !== 'codex' && !(await isExecutable(path))) continue;
    const ver = await runCapture(path, ['--version']);
    if (ver.code !== 0 && path === 'codex') continue;
    if (ver.code !== 0 && !(await isExecutable(path))) continue;
    return {
      path,
      versionText: (ver.stdout || ver.stderr || '').trim() || 'unknown',
    };
  }
  return null;
}
