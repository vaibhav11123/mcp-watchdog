import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@vscode/test-cli';
import { HOST_SHARDS } from './scripts/host-shards.mjs';

const repoRoot = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(repoRoot, 'mcp-watchdog-test');
const testRoot = path.join(repoRoot, '.vscode-test');

/** Set by scripts/test-host.mjs; unset runs every host test file in one instance. */
const shard = process.env.MCP_WATCHDOG_HOST_SHARD || 'all';
if (shard !== 'all' && !HOST_SHARDS[shard]) {
  throw new Error(`Unknown MCP_WATCHDOG_HOST_SHARD "${shard}"`);
}

/**
 * Host tests write workspace settings and mcp.json, so they run against a
 * throwaway copy. It stays under the repo so fixtures still resolve the root
 * node_modules; nested node_modules are linked, not copied.
 */
function copyWorkspace() {
  const base = fs.mkdtempSync(path.join(testRoot, `workspace-${shard}-`));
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
  dropNpxServers(path.join(dest, '.vscode', 'mcp.json'));
  process.on('exit', () => fs.rmSync(base, { recursive: true, force: true }));
  return dest;
}

/**
 * The fixture's `npx -y` servers are for manual F5 runs. Host tests keep them
 * disabled in Watchdog, but `workbench.mcp.startServer '*'` would still make
 * VS Code fetch and start unpinned packages from npm.
 */
function dropNpxServers(mcpJsonPath) {
  const parsed = JSON.parse(fs.readFileSync(mcpJsonPath, 'utf8'));
  for (const [name, server] of Object.entries(parsed.servers ?? {})) {
    if (server.command === 'npx') delete parsed.servers[name];
  }
  fs.writeFileSync(mcpJsonPath, `${JSON.stringify(parsed, null, 2)}\n`);
}

fs.mkdirSync(testRoot, { recursive: true });

export default defineConfig({
  files:
    shard === 'all'
      ? 'out-test/test/host/**/*.test.js'
      : HOST_SHARDS[shard].map((name) => `out-test/test/host/${name}.test.js`),
  version: process.env.VSCODE_VERSION || 'stable',
  workspaceFolder: copyWorkspace(),
  // One profile per instance: VS Code instances sharing a user-data dir hand off to each other.
  launchArgs: [
    '--disable-extensions',
    `--user-data-dir=${path.join(testRoot, `user-data-${shard}`)}`,
    `--extensions-dir=${path.join(testRoot, `extensions-${shard}`)}`,
  ],
  // Keep the developer's global MCP configs (~/.cursor/mcp.json and friends) out of host tests.
  env: { MCP_WATCHDOG_WORKSPACE_ONLY: '1' },
  mocha: { timeout: 120_000 },
});
