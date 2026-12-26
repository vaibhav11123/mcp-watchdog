import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BASE_ENV_NAMES,
  childEnv,
  ChildEnvError,
  CLOUD_SECRET_TARGETS,
  describeChildEnv,
  isSecretName,
  scrubSecretValues,
  secretNamesIn,
  type CloudSecret,
} from '../../../packages/reliability-bench/src/hygiene/childEnv';
import { execBounded } from '../../../packages/reliability-bench/src/swarm/exec';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

const PARENT_SECRET_NAMES = [
  'gemini',
  'groq',
  'openrouter',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GROQ_API_KEY',
  'OPENROUTER_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'SLACK_MCP_XOXB_TOKEN',
  'DATABASE_PASSWORD',
  'SSH_AUTH_SOCK',
  'CURSOR_SESSION_COOKIE',
  'PRIVATE_KEY',
  'Some_Credential',
];

function fakeValue(name: string): string {
  return `value-of-${name.toLowerCase()}-${Math.random().toString(36).slice(2, 10)}`;
}

function parentWithSecrets(base: NodeJS.ProcessEnv = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (typeof value === 'string' && !isSecretName(name)) {
      env[name] = value;
    }
  }
  env.PATH = env.PATH ?? env.Path ?? '/usr/bin';
  env.HOME = '/home/someone';
  env.UNRELATED_SETTING = 'not-for-children';
  for (const name of PARENT_SECRET_NAMES) {
    env[name] = fakeValue(name);
  }
  return env;
}

describe('child env allow-list', () => {
  it('passes only base variables and declared extras', () => {
    const source = parentWithSecrets();
    const env = childEnv({ source, extra: { NO_COLOR: '1' } });
    expect(env.PATH).toBe(source.PATH);
    expect(env.HOME).toBe('/home/someone');
    expect(env.NO_COLOR).toBe('1');
    expect(env.UNRELATED_SETTING).toBeUndefined();
    expect(secretNamesIn(env)).toEqual([]);
    for (const name of Object.keys(env)) {
      expect([...BASE_ENV_NAMES, 'NO_COLOR']).toContain(name.toUpperCase());
    }
  });

  it('has no secret-named variable in the base list', () => {
    expect(BASE_ENV_NAMES.filter((name) => isSecretName(name))).toEqual([]);
  });

  it('lets an extra override or remove a base variable', () => {
    const source = parentWithSecrets();
    const env = childEnv({ source, extra: { HOME: '/tmp/host-home', TERM: undefined } });
    expect(env.HOME).toBe('/tmp/host-home');
    expect('TERM' in env).toBe(false);
  });

  it('keeps one spelling when an extra differs only in case from a base variable', () => {
    const env = childEnv({ source: { Path: '/a', HOME: '/h' }, extra: { PATH: '/b' } });
    expect(Object.keys(env).filter((name) => name.toUpperCase() === 'PATH')).toEqual(['PATH']);
    expect(env.PATH).toBe('/b');
  });

  it('accepts mock placeholders for secret-named extras', () => {
    const env = childEnv({
      source: parentWithSecrets(),
      extra: { ANTHROPIC_API_KEY: 'sk-mock-not-used', GEMINI_API_KEY: 'mock-key' },
    });
    expect(secretNamesIn(env)).toEqual(['ANTHROPIC_API_KEY', 'GEMINI_API_KEY']);
    expect(env.ANTHROPIC_API_KEY).toBe('sk-mock-not-used');
  });

  it('refuses a secret-named extra that is not a mock, without echoing the value', () => {
    const source = parentWithSecrets();
    const leaked = source.GROQ_API_KEY!;
    let error: unknown;
    try {
      childEnv({ source, extra: { GROQ_API_KEY: leaked } });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(ChildEnvError);
    expect((error as Error).message).toContain('GROQ_API_KEY');
    expect((error as Error).message).not.toContain(leaked);
  });

  it('refuses a real parent secret even when it happens to contain "mock"', () => {
    const source = { ...parentWithSecrets(), OPENAI_API_KEY: 'real-mockingbird-value' };
    expect(() => childEnv({ source, extra: { OPENAI_API_KEY: 'real-mockingbird-value' } })).toThrow(
      ChildEnvError,
    );
  });

  it('never forwards the lowercase Cloud secrets on the deterministic track', () => {
    const source = parentWithSecrets();
    const env = childEnv({ source });
    for (const secret of Object.keys(CLOUD_SECRET_TARGETS)) {
      expect(env[secret]).toBeUndefined();
      expect(Object.values(env)).not.toContain(source[secret]);
    }
    expect(() => childEnv({ source, liveSecrets: ['gemini'] })).toThrow(ChildEnvError);
  });

  it.each(Object.entries(CLOUD_SECRET_TARGETS))(
    'maps %s to %s on the live track and nothing else',
    (secret, target) => {
      const source = parentWithSecrets();
      const env = childEnv({ source, track: 'live', liveSecrets: [secret as CloudSecret] });
      expect(env[target]).toBe(source[secret]);
      expect(secretNamesIn(env)).toEqual([target]);
      expect(env[secret]).toBeUndefined();
    },
  );

  it('fails closed when a live secret is missing, naming only the secret', () => {
    const source = parentWithSecrets();
    delete source.openrouter;
    expect(() => childEnv({ source, track: 'live', liveSecrets: ['openrouter'] })).toThrow(
      'Cloud secret openrouter is not set',
    );
  });

  it('refuses a live secret whose target is also set as an extra', () => {
    expect(() =>
      childEnv({
        source: parentWithSecrets(),
        track: 'live',
        liveSecrets: ['gemini'],
        extra: { GEMINI_API_KEY: 'mock-key' },
      }),
    ).toThrow(ChildEnvError);
  });

  it('describes an env by names only', () => {
    const source = parentWithSecrets();
    const env = childEnv({ source, track: 'live', liveSecrets: ['groq'] });
    const described = JSON.stringify(describeChildEnv(env));
    expect(described).toContain('GROQ_API_KEY');
    expect(described).not.toContain(source.groq!);
  });

  it('scrubs secret values out of captured text', () => {
    const source = parentWithSecrets();
    const text = `stderr: auth failed for ${source.gemini} and ${source.GITHUB_TOKEN}`;
    const scrubbed = scrubSecretValues(text, source);
    expect(scrubbed).toContain('[redacted:gemini]');
    expect(scrubbed).toContain('[redacted:GITHUB_TOKEN]');
    expect(scrubbed).not.toContain(source.gemini!);
  });
});

describe('child env reaching a real child', () => {
  const printNames = 'process.stdout.write(JSON.stringify(Object.keys(process.env)))';

  async function namesSeenByChild(env: Record<string, string>): Promise<string[]> {
    const result = await execBounded([process.execPath, '-e', printNames], {
      cwd: os.tmpdir(),
      env,
      timeoutMs: 30_000,
    });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout) as string[];
  }

  it('no secret-named variable reaches a deterministic child', async () => {
    const source = parentWithSecrets(process.env);
    const seen = await namesSeenByChild(
      childEnv({ source, extra: { ANTHROPIC_API_KEY: 'sk-mock-not-used' } }),
    );
    expect(seen.filter((name) => isSecretName(name))).toEqual(['ANTHROPIC_API_KEY']);
    expect(seen).not.toContain('UNRELATED_SETTING');
  });

  it('only the mapped host variable reaches a live child', async () => {
    const source = parentWithSecrets(process.env);
    const seen = await namesSeenByChild(
      childEnv({ source, track: 'live', liveSecrets: ['gemini'] }),
    );
    expect(seen.filter((name) => isSecretName(name))).toEqual(['GEMINI_API_KEY']);
  });
});

/** Text of each call's argument list, for `marker(`...`)` call sites. */
function callArguments(text: string, marker: RegExp): string[] {
  const calls: string[] = [];
  const re = new RegExp(marker.source, 'g');
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    for (let i = open; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) {
          calls.push(text.slice(open, i + 1));
          break;
        }
      }
    }
  }
  return calls;
}

describe('child env at every spawn site', () => {
  const roots = ['reliability-bench', 'detection-harness'].map((pkg) =>
    path.join(REPO_ROOT, 'packages', pkg, 'src'),
  );
  const files: string[] = [];
  for (const root of roots) {
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const abs = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(abs);
        } else if (entry.name.endsWith('.ts')) {
          files.push(abs);
        }
      }
    };
    walk(root);
  }

  it('finds the runner sources', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  // Wire-tap relays must hand their upstream exactly the env their host gave them, or tapping
  // would change what the server sees; bench callers launch them with an explicit env.
  const transparentRelays = new Set([
    'packages/reliability-bench/src/stdio/wireTapProxyMain.ts',
    'packages/reliability-bench/src/effectiveAccess/x0/wireTapLaunch.ts',
    'packages/reliability-bench/src/effectiveAccess/x1/wireTapLauncherMain.ts',
  ]);

  it('exempts only relays that exist', () => {
    for (const rel of transparentRelays) {
      expect(fs.existsSync(path.join(REPO_ROOT, rel))).toBe(true);
    }
  });

  it.each(files.map((file) => [path.relative(REPO_ROOT, file).split(path.sep).join('/'), file]))(
    '%s passes no inherited process.env to a child',
    (rel, file) => {
      const text = fs.readFileSync(file, 'utf8');
      if (!transparentRelays.has(rel)) {
        expect(text).not.toMatch(/\.\.\.process\.env\b/);
        expect(text).not.toMatch(/env:\s*process\.env\b/);
        expect(text).not.toMatch(/Object\.entries\(process\.env\)/);
      }
      if (!rel.includes('/hygiene/')) {
        // Deterministic-track code; live routes are added by the live-track step.
        expect(text).not.toMatch(/liveSecrets/);
      }
      for (const call of callArguments(text, /(?<![.\w])spawn\(/)) {
        if (/^\(\s*\w+\s*:/.test(call)) {
          continue;
        }
        expect(call).toMatch(/\benv\s*[:,}]/);
      }
      for (const call of [
        ...callArguments(text, /new StdioClientTransport\(/),
        ...callArguments(text, /AppServerClient\.start\(/),
      ]) {
        expect(call).toMatch(/env:\s*(childEnv\(|getDefaultEnvironment\()/);
      }
    },
  );
});
