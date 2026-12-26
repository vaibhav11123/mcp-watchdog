import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = path.join(__dirname, '../../scripts/check-no-secrets.sh');

// Built at run time so this file never holds a value the scan itself would flag.
const awsKey = 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP';
const githubToken = 'gh' + 'p_' + 'a'.repeat(24);

const repos: string[] = [];

function repo(files: Record<string, string>, opts: { untracked?: Record<string, string> } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'check-no-secrets-'));
  repos.push(root);
  const write = (rel: string, body: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  };
  write('scripts/check-no-secrets.sh', fs.readFileSync(script, 'utf8'));
  for (const [rel, body] of Object.entries(files)) write(rel, body);
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
  };
  git('init', '-q');
  git('add', '-A');
  for (const [rel, body] of Object.entries(opts.untracked ?? {})) write(rel, body);
  return root;
}

function scan(root: string) {
  const r = spawnSync('bash', ['scripts/check-no-secrets.sh'], { cwd: root, encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

afterEach(() => {
  for (const root of repos.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

// Git for Windows' bash is not reliably the `bash` on PATH; the scan runs in Linux CI and releases.
describe.skipIf(process.platform === 'win32')('scripts/check-no-secrets.sh', () => {
  it('passes a clean repo', () => {
    const r = scan(repo({ 'README.md': 'Never paste AKIA… or ghp_… keys here.\n' }));
    expect(r).toMatchObject({ status: 0, stdout: 'check-no-secrets: OK\n' });
  });

  it('fails on a planted token and names the file and line', () => {
    const r = scan(
      repo({
        'README.md': 'ok\n',
        'docs/notes with space.md': `line one\nkey ${awsKey}\n`,
        'src/a.ts': `const t = '${githubToken}';\n`,
      }),
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`docs/notes with space.md:2:key ${awsKey}`);
    expect(r.stderr).toContain(`src/a.ts:1:const t = '${githubToken}';`);
  });

  it('flags a token inside a tracked binary file', () => {
    const r = scan(repo({ 'media/x.png': `\u0000PNG${awsKey}\u0000` }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('media/x.png');
  });

  it('skips allow-listed fixtures and untracked files', () => {
    const r = scan(
      repo(
        { 'test/unit/secretRedact.test.ts': `const k = '${awsKey}';\n` },
        { untracked: { 'scratch.txt': githubToken } },
      ),
    );
    expect(r).toMatchObject({ status: 0, stdout: 'check-no-secrets: OK\n' });
  });

  it('fails when a repo-local .cursor/mcp.json exists', () => {
    const root = repo({ 'README.md': 'ok\n' });
    fs.mkdirSync(path.join(root, '.cursor'));
    fs.writeFileSync(path.join(root, '.cursor', 'mcp.json'), '{}');
    const r = scan(root);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('.cursor/mcp.json');
  });

  it('exits 2 when git cannot scan', () => {
    const root = repo({ 'README.md': 'ok\n' });
    fs.rmSync(path.join(root, '.git'), { recursive: true, force: true });
    const r = scan(root);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('check-no-secrets: ERROR');
  });
});
