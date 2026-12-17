import type { CauseId, DiagnosisConfidence, LegacyFailureClass } from './types';
import {
  failureTextImpliesRetryExhausted,
  resolveFailureText,
  type FailureTextInput,
} from './failureText';

export interface ClassifyCauseInput extends FailureTextInput {
  serverName?: string;
}

export interface ClassifyCauseResult {
  causeId: CauseId;
  confidence: DiagnosisConfidence;
  evidence: string[];
  retryExhausted: boolean;
}

/**
 * Server-name-agnostic cause classifier (ARCH §5).
 * Vendor recipes overlay after class — not here.
 */
export function classifyCause(input: ClassifyCauseInput): ClassifyCauseResult {
  const err = resolveFailureText(input);
  const name = input.serverName || '';
  const retryExhausted = failureTextImpliesRetryExhausted(input);
  const evidence: string[] = [];
  if (err) evidence.push(err.length > 200 ? `${err.slice(0, 200)}…` : err);
  if (retryExhausted) evidence.push('retryExhausted');

  if (
    /session has expired|reauthenticate|aws login|expired.*credential|credential.*expired/i.test(
      err,
    )
  ) {
    return { causeId: 'auth.expired', confidence: 'high', evidence, retryExhausted };
  }
  if (/aws/i.test(name) && /-32602/.test(err) && /invalid request parameters/i.test(err)) {
    return { causeId: 'auth.expired', confidence: 'medium', evidence, retryExhausted };
  }

  if (
    /no token provided|missing api key|missing.*token|provide a valid token|api key.*required/i.test(
      err,
    )
  ) {
    return { causeId: 'auth.missing', confidence: 'high', evidence, retryExhausted };
  }

  if (/www-authenticate|protected resource metadata|\bprm\b|oauth/i.test(err)) {
    return { causeId: 'auth.oauth_needed', confidence: 'medium', evidence, retryExhausted };
  }

  if (
    /auth required \(http 401\)|unauthorized|forbidden|\b401\b|\b403\b|invalid token|invalid api key/i.test(
      err,
    )
  ) {
    return { causeId: 'auth.rejected', confidence: 'high', evidence, retryExhausted };
  }

  // Unix: Node `spawn … ENOENT` / shell "command not found".
  // Windows: CreateProcess / cmd often say "cannot find the path|file specified"
  // or "'foo' is not recognized as an internal or external command" — without the
  // ENOENT token. Miss those → retryExhausted falls through as spawn.closed
  // (CI: unit (windows-latest) on PR #17).
  if (
    /ENOENT|command not found|spawn .+ ENOENT|cannot find the (path|file) specified|is not recognized as (an internal or external command|a command)/i.test(
      err,
    )
  ) {
    return { causeId: 'spawn.enoent', confidence: 'high', evidence, retryExhausted };
  }
  if (/-32000:\s*Connection closed|Connection closed/i.test(err)) {
    return { causeId: 'spawn.closed', confidence: 'medium', evidence, retryExhausted };
  }

  // The server answers, but not as MCP: a refused initialize, a JSON parse error
  // on the wire, or a protocol revision nobody supports.
  if (
    /unsupported protocol version|protocol version .*not supported|server'?s protocol version|unexpected token|not valid json|is not valid json|json-?rpc parse|parse error|initialize refused|invalid request.*initialize/i.test(
      err,
    )
  ) {
    return { causeId: 'protocol.incompatible', confidence: 'high', evidence, retryExhausted };
  }

  // The connection and the handshake work; tool discovery is what fails.
  if (
    /tool discovery failed|tools\/list failed|failed to list tools|catalog index unavailable|list tools .*error/i.test(
      err,
    )
  ) {
    return { causeId: 'discovery.failed', confidence: 'high', evidence, retryExhausted };
  }

  // MCP JSON-RPC request timeout — before retryExhausted → spawn.closed.
  // Require the "Request timed out" phrase (not bare -32001 Session not found).
  // ETIMEDOUT stays on transport.http below.
  if (/Request timed out/i.test(err)) {
    return { causeId: 'transport.timeout', confidence: 'high', evidence, retryExhausted };
  }

  if (
    /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|fetch failed|network|sse|streamable http/i.test(err) &&
    !/token|auth|unauthorized|401/i.test(err)
  ) {
    return { causeId: 'transport.http', confidence: 'medium', evidence, retryExhausted };
  }

  // Bare retry exhaustion is a *symptom*, not proof the process closed.
  // Return generic so diagnose() can mark abstained + missingEvidence.
  if (retryExhausted) {
    return { causeId: 'generic', confidence: 'low', evidence, retryExhausted };
  }

  return { causeId: 'generic', confidence: 'low', evidence, retryExhausted };
}

export function causeIdToLegacyFailureClass(causeId: CauseId): LegacyFailureClass {
  switch (causeId) {
    case 'auth.expired':
      return 'aws_session';
    case 'auth.missing':
    case 'auth.rejected':
    case 'auth.oauth_needed':
      return 'auth';
    case 'spawn.enoent':
    case 'spawn.closed':
      return 'spawn';
    case 'transport.http':
    case 'transport.timeout':
    case 'discovery.failed':
    case 'protocol.incompatible':
    case 'generic':
      return 'generic';
    default:
      return 'generic';
  }
}

export function legacyFailureClassToCauseId(cls: LegacyFailureClass): CauseId {
  switch (cls) {
    case 'aws_session':
      return 'auth.expired';
    case 'auth':
      return 'auth.rejected';
    case 'spawn':
      return 'spawn.enoent';
    default:
      return 'generic';
  }
}
