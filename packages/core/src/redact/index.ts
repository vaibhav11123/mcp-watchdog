/**
 * One redaction module for everything Watchdog writes for a person to read:
 * env var values from recordings (`../wiretap/redact`), credential shapes in
 * any text, and machine paths and ids for shared and public output.
 */

export * from './credentials';
export * from './publicOutput';
export {
  applyRedactions,
  redactArgs,
  redactStderrLine,
  redactionsFromEnv,
  type Redaction,
} from '../wiretap/redact';
