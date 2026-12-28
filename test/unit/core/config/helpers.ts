import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { LoaderContext } from '../../../../packages/core/src/config';

export interface TempMachine {
  ctx: LoaderContext;
  home: string;
  cwd: string;
  write(rel: string, contents: string | object, base?: 'home' | 'cwd'): string;
  cleanup(): void;
}

/**
 * A throwaway home and project folder, never the real home directory. The loader is told the
 * platform is Linux so expected paths read the same on every CI runner; `write` joins with `/`
 * to match, which Windows file APIs accept.
 */
export function tempMachine(env: Record<string, string | undefined> = {}): TempMachine {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpw-multihost-'));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'work', 'proj');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return {
    ctx: { cwd, home, platform: 'linux', env },
    home,
    cwd,
    write(rel, contents, base = 'home') {
      const file = path.posix.join(base === 'home' ? home : cwd, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        typeof contents === 'string' ? contents : JSON.stringify(contents, null, 2),
      );
      return file;
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** In-memory files keyed by exact path, for describing Windows and macOS layouts on any OS. */
export function memoryReader(files: Record<string, string | object>): (p: string) => string {
  return (p) => {
    if (!(p in files)) {
      throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
    }
    const v = files[p]!;
    return typeof v === 'string' ? v : JSON.stringify(v);
  };
}
