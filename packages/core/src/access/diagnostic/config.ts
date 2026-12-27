/**
 * What the harness tells the diagnostic about one recorded session: who made
 * the calls and which access policy they were meant to work under. The wire
 * carries neither, so both come from here. Shared by the offline CLI and the
 * proxy's opt-in live monitor.
 */

import type { AgentAttribution, FilesystemPolicyInput } from '../evidence';

export interface DiagnosticSessionConfig {
  /** Label for the session in reports; defaults to the log's file name or session id. */
  readonly label?: string;
  readonly attribution?: AgentAttribution;
  readonly policy?: FilesystemPolicyInput;
  readonly sessionId?: string;
  readonly serverInstanceId?: string;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stringList(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((s) => typeof s === 'string');
}

function optionalString(o: Record<string, unknown>, key: string, path: string, errors: string[]) {
  if (o[key] !== undefined && typeof o[key] !== 'string')
    errors.push(`${path}.${key}: not a string`);
}

/** Validate parsed JSON as a session config. Returns the problems found; empty means valid. */
export function validateDiagnosticSessionConfig(value: unknown, path = 'config'): string[] {
  const errors: string[] = [];
  if (!isObject(value)) return [`${path}: not an object`];
  for (const key of Object.keys(value)) {
    if (!['label', 'attribution', 'policy', 'sessionId', 'serverInstanceId'].includes(key)) {
      errors.push(`${path}.${key}: unknown field`);
    }
  }
  optionalString(value, 'label', path, errors);
  optionalString(value, 'sessionId', path, errors);
  optionalString(value, 'serverInstanceId', path, errors);

  const a = value.attribution;
  if (a !== undefined) {
    if (!isObject(a) || typeof a.agent_id !== 'string' || a.agent_id === '') {
      errors.push(`${path}.attribution.agent_id: required string`);
    } else {
      if (a.parent_agent_id !== null && typeof a.parent_agent_id !== 'string') {
        errors.push(`${path}.attribution.parent_agent_id: string or null`);
      }
      optionalString(a, 'basis', `${path}.attribution`, errors);
    }
  }

  const p = value.policy;
  if (p !== undefined) {
    if (!isObject(p)) {
      errors.push(`${path}.policy: not an object`);
    } else {
      optionalString(p, 'policy_id', `${path}.policy`, errors);
      optionalString(p, 'role', `${path}.policy`, errors);
      if (p.configured_dirs !== undefined && !stringList(p.configured_dirs)) {
        errors.push(`${path}.policy.configured_dirs: list of paths`);
      }
      const d = p.declared;
      if (d !== undefined && d !== null) {
        if (!isObject(d) || !stringList(d.allow)) {
          errors.push(`${path}.policy.declared.allow: list of paths`);
        } else if (d.deny !== undefined && !stringList(d.deny)) {
          errors.push(`${path}.policy.declared.deny: list of paths`);
        }
      }
    }
  }
  return errors;
}

/** Parse and validate; throws with every problem listed. */
export function parseDiagnosticSessionConfig(text: string): DiagnosticSessionConfig {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (err) {
    throw new Error(`config: not JSON (${(err as Error).message})`);
  }
  const errors = validateDiagnosticSessionConfig(value);
  if (errors.length > 0) throw new Error(errors.join('; '));
  return value as DiagnosticSessionConfig;
}
