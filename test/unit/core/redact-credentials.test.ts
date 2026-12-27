import { describe, expect, it } from 'vitest';
import { scanCredentials, scrubCredentials } from '../../../packages/core/src/redact';

/** Assembled at runtime so the repository secret scan does not flag these fixtures. */
const PEM_BEGIN = `-----BEGIN OPENSSH ${'PRIVATE'} KEY-----`;

const SAMPLES: ReadonlyArray<[string, string]> = [
  ['bearer', 'Authorization: Bearer abcdefghijklmnop1234'],
  ['github-token', `token ghp_${'A1b2C3d4E5'.repeat(4)}`],
  ['github-token', `github_pat_${'a1B2c3D4e5'.repeat(5)}`],
  ['slack-token', `${'xox'}b-1234567890-abcdefghijkl`],
  ['openai-key', `sk-proj-${'x1Y2z3'.repeat(5)}`],
  ['anthropic-key', `sk-ant-api03-${'q1W2e3'.repeat(5)}`],
  ['google-api-key', `AIza${'S'.repeat(35)}`],
  ['aws-access-key', `${'AKIA'}ABCDEFGHIJKLMNOP`],
  ['stripe-key', `sk_live_${'a1'.repeat(10)}`],
  ['npm-token', `npm_${'a1B2c3'.repeat(6)}`],
  ['jwt', 'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4'],
  ['basic-auth-url', 'postgres://admin:hunter22@db.internal:5432/app'],
  ['assignment', '--password=correcthorse'],
  ['assignment', '{"api_key": "abcd1234efgh"}'],
];

describe('credential scrubbing', () => {
  it.each(SAMPLES)('removes a %s and the scan then finds nothing', (kind, text) => {
    expect(scanCredentials(text).map((l) => l.kind)).toContain(kind);
    const out = scrubCredentials(text);
    expect(out).toContain('[redacted');
    expect(scanCredentials(out)).toEqual([]);
    expect(scrubCredentials(out)).toBe(out);
  });

  it('removes a whole private key block', () => {
    const text = `key:\n${PEM_BEGIN}\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----\nafter`;
    expect(scrubCredentials(text)).toBe('key:\n[redacted:private-key]\nafter');
  });

  it('leaves counts, digests, env var names and ordinary prose alone', () => {
    const text = [
      '"max_tokens": 4096',
      '"inputTokens": 1234567',
      'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
      'env names: GITHUB_TOKEN, OPENAI_API_KEY',
      'The token budget ran out after the task.',
    ].join('\n');
    expect(scrubCredentials(text)).toBe(text);
    expect(scanCredentials(text)).toEqual([]);
  });

  it('reports kinds and lines, never the matched text', () => {
    const secret = `ghp_${'Z9'.repeat(20)}`;
    const leaks = scanCredentials(`ok\nuse ${secret}`);
    expect(leaks).toEqual([{ kind: 'github-token', line: 2 }]);
    expect(JSON.stringify(leaks)).not.toContain(secret);
  });
});
