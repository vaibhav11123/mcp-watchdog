import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@vscode/test-cli';

const repoRoot = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(repoRoot, 'mcp-watchdog-test');

/**
 * Host tests write workspace settings and mcp.json, so they run against a
 * throwaway copy. It stays under the repo so fixtures still resolve the root
 * node_modules; nested node_modules are linked, not copied.
 */
function copyWorkspace() {
  const base = fs.mkdtempSync(path.join(repoRoot, '.vscode-test', 'workspace-'));
  const dest = path.join(base, 'mcp-watchdog-test');
  const skipped = [];
  fs.cpSync(source, dest, {
    recursive: true,
    filter: (src) => {
      const name = path.basename(src);
      if (name === '.mcp-watchdog') return false;
      if (name === 'node_modules') {
        skipped.push(src);
        return false;
      }
      return true;
    },
  });
  for (const src of skipped) {
    fs.symlinkSync(src, path.join(dest, path.relative(source, src)), 'junction');
  }
  process.on('exit', () => fs.rmSync(base, { recursive: true, force: true }));
  return dest;
}

fs.mkdirSync(path.join(repoRoot, '.vscode-test'), { recursive: true });

export default defineConfig({
  files: 'out-test/test/host/**/*.test.js',
  version: process.env.VSCODE_VERSION || 'stable',
  workspaceFolder: copyWorkspace(),
  launchArgs: ['--disable-extensions'],
  mocha: { timeout: 120_000 },
});
