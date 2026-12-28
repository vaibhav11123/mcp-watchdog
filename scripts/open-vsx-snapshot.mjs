// Convert a registry response into a small, validated, public build input.
// No credentials or runtime tracking. If fetching fails, the workflow keeps
// the dated checked-in snapshot instead of inventing a current count.
import fs from 'node:fs';
const [input, output] = process.argv.slice(2);
const raw = JSON.parse(fs.readFileSync(input, 'utf8'));
if (
  raw.namespace !== 'mcp-watchdog' ||
  raw.name !== 'mcp-watchdog' ||
  !Number.isSafeInteger(raw.downloadCount) ||
  raw.downloadCount < 0 ||
  !/^\d+\.\d+\.\d+(?:[-.a-z0-9]*)$/.test(raw.version)
) {
  throw Error('Unexpected Open VSX registry response');
}
const snap = {
  namespace: raw.namespace,
  name: raw.name,
  version: raw.version,
  downloadCount: raw.downloadCount,
  observedAt: new Date().toISOString().slice(0, 10),
  source: 'https://open-vsx.org/api/mcp-watchdog/mcp-watchdog/latest',
};
fs.writeFileSync(output, JSON.stringify(snap, null, 2) + '\n');
