import * as fs from 'fs';
import * as path from 'path';

/** The extension's package.json version: next to dist/cli.js in a VSIX, two levels up in a clone. */
export function cliVersion(from = __dirname): string {
  let dir = from;
  for (let i = 0; i < 4; i++) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === 'mcp-watchdog' && pkg.version) return pkg.version;
    } catch {
      /* keep looking upward */
    }
    dir = path.dirname(dir);
  }
  return 'unknown';
}
