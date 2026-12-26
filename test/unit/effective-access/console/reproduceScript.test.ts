import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertSingleCommands,
  buildConsole,
} from '../../../../packages/reliability-bench/src/effectiveAccess/console';
import {
  DOWNLOADS_REL,
  Evidence,
} from '../../../../packages/reliability-bench/src/effectiveAccess/console/evidence';

const REPO = path.resolve(__dirname, '../../../..');
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

/**
 * Stands in for `npx tsx scripts/...`: logs each call, and for `--install`
 * refuses a hosts dir that already has node_modules, as the ea-x2, ea-x7 and
 * ea-x8 scripts do. NPX_REFUSE=<script> makes that script's install refuse.
 */
const NPX_STUB = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$NPX_LOG"
args=("$@")
install=0; dir=""; default=""; script=""
for ((i = 0; i < \${#args[@]}; i++)); do
  case "\${args[i]}" in
    --install) install=1 ;;
    --hosts-dir) dir="\${args[i + 1]}" ;;
    scripts/ea-x[278]-*.ts)
      script="\${args[i]}"
      default="\${TMPDIR}/$(basename "\${args[i]}" | cut -d- -f1,2)-hosts" ;;
  esac
done
dir="\${dir:-$default}"
if [ "$install" = 1 ]; then
  if [ -d "$dir/node_modules" ] || [ "$script" = "scripts/\${NPX_REFUSE:-none}" ]; then
    echo "$dir already has node_modules; pass an empty --hosts-dir for a fresh install" >&2
    exit 1
  fi
  mkdir -p "$dir/node_modules"
fi
`;

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function generatedScript(): string {
  const built = buildConsole(Evidence.load(REPO), COMMIT, null);
  return built.outputs.get(`${DOWNLOADS_REL}/reproduce.sh`)!;
}

/** A checkout-like cwd, a temp dir holding installs an earlier run left, and a stub npx. */
function sandbox(stale: string[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ea-reproduce-test-'));
  temps.push(root);
  const cwd = path.join(root, 'checkout');
  const tmp = path.join(root, 'tmp');
  const bin = path.join(root, 'bin');
  for (const dir of [cwd, tmp, bin]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(cwd, 'package.json'), '{}\n');
  fs.writeFileSync(path.join(bin, 'npx'), NPX_STUB, { mode: 0o755 });
  for (const name of stale) fs.mkdirSync(path.join(tmp, name, 'node_modules'), { recursive: true });
  const log = path.join(root, 'npx.log');
  const run = (script: string, args: string[], env: Record<string, string> = {}) => {
    const file = path.join(root, 'reproduce.sh');
    fs.writeFileSync(file, script);
    const r = spawnSync('bash', [file, ...args], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
        TMPDIR: tmp,
        NPX_LOG: log,
        ...env,
      },
    });
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls };
  };
  return { tmp, run };
}

const STALE = ['ea-x2-hosts', 'ea-x7-hosts', 'ea-x8-hosts'];

// Git for Windows' bash is not reliably the `bash` on PATH; reproduce.sh targets Linux.
describe.skipIf(process.platform === 'win32')('reproduce.sh fails closed', () => {
  it('reproduces the old skip: a chained step over a stale install exits 0 without running', () => {
    const { run } = sandbox(STALE);
    const chained = [
      'set -euo pipefail',
      'npx tsx scripts/ea-x2-delegate.ts --install && npx tsx scripts/ea-x2-delegate.ts',
      'echo step finished',
    ].join('\n');
    const r = run(chained, []);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('step finished');
    expect(r.calls).toEqual(['tsx scripts/ea-x2-delegate.ts --install']);
  });

  it('runs every install and series in a fresh work dir, ignoring stale installs', () => {
    const { tmp, run } = sandbox(STALE);
    const r = run(generatedScript(), ['delegation-drift-controls']);
    expect(r.status, r.stderr).toBe(0);
    const work = /work dir: (\S+)/.exec(r.stdout)?.[1];
    expect(work).toBeDefined();
    expect(path.dirname(work!)).toBe(tmp);
    expect(path.basename(work!)).toMatch(/^ea-reproduce\./);
    expect(r.calls).toEqual([
      `tsx scripts/ea-x2-delegate.ts --install --hosts-dir ${work}/x2-hosts`,
      `tsx scripts/ea-x2-delegate.ts --hosts-dir ${work}/x2-hosts`,
      `tsx scripts/ea-x7-drift.ts --install --hosts-dir ${work}/x7-hosts`,
      `tsx scripts/ea-x7-drift.ts --hosts-dir ${work}/x7-hosts --servers-dir ${work}/x7-servers`,
      `tsx scripts/ea-x8-controls.ts --install --hosts-dir ${work}/x8-hosts --server-dir ${work}/x8-server`,
      `tsx scripts/ea-x8-controls.ts --hosts-dir ${work}/x8-hosts --server-dir ${work}/x8-server`,
    ]);
  });

  it('stops on a refused install, before the series and every later command', () => {
    const { run } = sandbox();
    const r = run(generatedScript(), ['delegation-drift-controls', 'compare'], {
      NPX_REFUSE: 'ea-x2-delegate.ts',
    });
    expect(r.status).not.toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatch(/^tsx scripts\/ea-x2-delegate\.ts --install /);
    expect(r.stderr).toContain('already has node_modules');
    expect(r.stderr).toMatch(
      /reproduce\.sh: step delegation-drift-controls failed \(exit 1\): npx tsx scripts\/ea-x2-delegate\.ts --install/,
    );
    expect(r.stdout).not.toContain('== compare');
  });

  it('stops before any step when the work dir cannot be created', () => {
    const { run } = sandbox();
    const r = run(generatedScript(), ['delegation-drift-controls'], {
      TMPDIR: '/nonexistent/ea-reproduce-test',
    });
    expect(r.status).not.toBe(0);
    expect(r.calls).toEqual([]);
    expect(r.stderr).toContain('reproduce.sh: step start failed');
  });
});

describe('reproduce steps', () => {
  it('are single commands, so set -e sees every failure', () => {
    const built = buildConsole(Evidence.load(REPO), COMMIT, null);
    expect(() => assertSingleCommands(built.model.reproduce)).not.toThrow();
    expect(() =>
      assertSingleCommands([
        { id: 'x', title: 'x', needs: '', expect: '', commands: ['a --install && a'] },
      ]),
    ).toThrow(/reproduce step x chains commands/);
  });
});
