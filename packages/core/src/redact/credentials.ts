/**
 * Credential scrubbing and scanning for anything Watchdog writes for a person
 * to read (reports, exports). Env var and header values are never written;
 * this is the backstop for credentials that reached a recorded string some
 * other way (a frame body, an argv value, a stderr line).
 *
 * The scan reports kinds and line numbers, never the matched text.
 */

export type CredentialKind =
  | 'private-key'
  | 'bearer'
  | 'basic-auth-url'
  | 'jwt'
  | 'github-token'
  | 'slack-token'
  | 'openai-key'
  | 'anthropic-key'
  | 'google-api-key'
  | 'aws-access-key'
  | 'stripe-key'
  | 'npm-token'
  | 'assignment';

interface Rule {
  readonly kind: CredentialKind;
  readonly re: RegExp;
  readonly replace: string;
}

/**
 * Order matters: whole private-key blocks and `Bearer` first, so a token
 * inside them is labelled once, then prefixed token shapes, then `name=value`
 * assignments whose name says secret.
 */
const RULES: readonly Rule[] = [
  {
    kind: 'private-key',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: '[redacted:private-key]',
  },
  { kind: 'bearer', re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replace: 'Bearer [redacted]' },
  {
    kind: 'basic-auth-url',
    re: /\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@"'<>]+:[^/\s@"'<>]+@/gi,
    replace: '$1[redacted]@',
  },
  {
    kind: 'jwt',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    replace: '[redacted:jwt]',
  },
  {
    kind: 'github-token',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g,
    replace: '[redacted:github-token]',
  },
  {
    kind: 'slack-token',
    re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
    replace: '[redacted:slack-token]',
  },
  {
    kind: 'anthropic-key',
    re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
    replace: '[redacted:anthropic-key]',
  },
  {
    kind: 'openai-key',
    re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g,
    replace: '[redacted:openai-key]',
  },
  { kind: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}/g, replace: '[redacted:google-api-key]' },
  {
    kind: 'aws-access-key',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: '[redacted:aws-access-key]',
  },
  {
    kind: 'stripe-key',
    re: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
    replace: '[redacted:stripe-key]',
  },
  { kind: 'npm-token', re: /\bnpm_[A-Za-z0-9]{36}\b/g, replace: '[redacted:npm-token]' },
  {
    kind: 'assignment',
    re: /\b([A-Za-z0-9_.-]*(?:api[_-]?key|token|secret|passw(?:or)?d|authorization|cookie|credential)[A-Za-z0-9_.-]*)(["']?\s*[:=]\s*["']?)(?!\[redacted)(?=[^\s"'&,;}<>]*[A-Za-z])[^\s"'&,;}<>]{6,}/gi,
    replace: '$1$2[redacted]',
  },
];

/** Replaces every credential shape with a `[redacted…]` label. Idempotent. */
export function scrubCredentials(text: string): string {
  let out = text;
  for (const rule of RULES) out = out.replace(rule.re, rule.replace);
  return out;
}

/** The scan reads line by line, so a key block is caught by its header line. */
const SCAN_RULES: readonly Rule[] = RULES.map((rule) =>
  rule.kind === 'private-key' ? { ...rule, re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g } : rule,
);

export interface CredentialLeak {
  readonly kind: CredentialKind;
  readonly line: number;
}

/** Credential shapes left in `text`, by kind and 1-based line; never the matched text. */
export function scanCredentials(text: string): CredentialLeak[] {
  const leaks: CredentialLeak[] = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    for (const rule of SCAN_RULES) {
      for (const m of line.matchAll(rule.re)) {
        if (!m[0].includes('[redacted')) leaks.push({ kind: rule.kind, line: i + 1 });
      }
    }
  });
  return leaks;
}
