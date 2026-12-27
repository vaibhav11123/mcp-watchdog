/**
 * Scrubbing of env var values from wire-tap records. The recorder keeps env
 * var names; values that could be credentials are replaced wherever they
 * appear in a recorded string (frames, stderr, argv).
 */

const SECRET_NAME =
  /(TOKEN|SECRET|PASSW|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|AUTH|CREDENTIAL|COOKIE|SESSION|BEARER)/i;

/** Lowercase Cloud secret names that carry provider keys on the live track. */
const KNOWN_SECRET_NAMES = new Set(['gemini', 'groq', 'openrouter']);

function looksLikeToken(value: string): boolean {
  return (
    value.length >= 20 && !/[\s/\\]/.test(value) && /[A-Za-z]/.test(value) && /[0-9]/.test(value)
  );
}

export interface Redaction {
  name: string;
  value: string;
}

/**
 * Shorter values are common words and path segments (CI images set
 * `PGPASSWORD=root`), and scrubbing them would corrupt recorded paths.
 */
const MIN_SECRET_VALUE_LENGTH = 8;

/**
 * Env entries whose values must never be recorded: secret-looking names (with
 * values of 8+ chars) and any token-shaped value regardless of name. Path-like
 * values are left alone so allowed-directory evidence stays intact.
 */
export function redactionsFromEnv(env: Record<string, string | undefined>): Redaction[] {
  const out: Redaction[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string' || value.length < MIN_SECRET_VALUE_LENGTH) continue;
    if (SECRET_NAME.test(name) || KNOWN_SECRET_NAMES.has(name) || looksLikeToken(value)) {
      out.push({ name, value });
    }
  }
  return out.sort((a, b) => b.value.length - a.value.length);
}

export function applyRedactions(text: string, redactions: readonly Redaction[]): string {
  let out = text;
  for (const { name, value } of redactions) {
    if (out.includes(value)) out = out.split(value).join(`[redacted:${name}]`);
  }
  return out;
}

const SECRET_FLAG = /^--?[\w.-]*(token|secret|passw|key|auth|credential|cookie|bearer)[\w.-]*$/i;

/**
 * Redact argv values passed through secret-named flags (`--api-key=x` and
 * `--api-key x`), then scrub env values.
 */
export function redactArgs(args: readonly string[], redactions: readonly Redaction[]): string[] {
  const out: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      out.push('[redacted]');
      redactNext = false;
      continue;
    }
    const eq = arg.indexOf('=');
    if (arg.startsWith('-') && eq > 0 && SECRET_FLAG.test(arg.slice(0, eq))) {
      out.push(`${arg.slice(0, eq)}=[redacted]`);
      continue;
    }
    if (SECRET_FLAG.test(arg)) redactNext = true;
    out.push(applyRedactions(arg, redactions));
  }
  return out;
}

export function redactStderrLine(line: string, redactions: readonly Redaction[]): string {
  return applyRedactions(line, redactions)
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(
      /\b(api[_-]?key|token|secret|password|authorization)(\s*[:=]\s*)\S+/gi,
      '$1$2[redacted]',
    );
}
