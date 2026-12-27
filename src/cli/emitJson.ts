import * as fs from 'fs';
import * as path from 'path';
import { CLI_SCHEMA, capFindings, type CliFinding } from './contract';

const DEFAULT_BUDGET = 8 * 1024;

const ENVELOPE_KEYS = [
  'schema',
  'command',
  'outcome',
  'exitCode',
  'summary',
  'checked',
  'approval',
  'nextAction',
  'verification',
  'generator',
  'generatedAt',
] as const;

/**
 * The pointer printed instead of an over-budget document. A v1 document keeps
 * its envelope, with as many findings as fit (failing and unknown ones first).
 */
function spillStub(value: unknown, spillPath: string, budget: number): Record<string, unknown> {
  const v = (value ?? {}) as Record<string, unknown>;
  const stub: Record<string, unknown> = {
    ok: (v.ok as boolean | undefined) ?? false,
    spilled: true,
    path: spillPath,
    note: 'Payload exceeded token budget; full JSON written to path',
  };
  if (v.schema !== CLI_SCHEMA) return stub;
  for (const key of ENVELOPE_KEYS) if (key in v) stub[key] = v[key];
  const findings = (v.findings as CliFinding[] | undefined) ?? [];
  const omittedBefore = (v.findingsOmitted as number | undefined) ?? 0;
  let kept = findings.length;
  const fits = () =>
    Buffer.byteLength(
      JSON.stringify({ ...stub, findings: capFindings(findings, kept), findingsOmitted: 0 }),
      'utf8',
    ) <= budget;
  while (kept > 0 && !fits()) kept--;
  stub.findings = capFindings(findings, kept);
  const omitted = omittedBefore + findings.length - kept;
  if (omitted > 0) stub.findingsOmitted = omitted;
  return stub;
}

/** Compact JSON to stdout; spill large payloads to .mcp-watchdog/last-run.json and print a pointer. */
export function emitJson(
  value: unknown,
  opts: {
    pretty?: boolean;
    cwd?: string;
    budgetBytes?: number;
    write?: (text: string) => void;
  } = {},
): void {
  const write = opts.write ?? ((t: string) => void process.stdout.write(t));
  const pretty = opts.pretty === true;
  let text = pretty ? `${JSON.stringify(value, null, 2)}\n` : `${JSON.stringify(value)}\n`;
  const budget = opts.budgetBytes ?? DEFAULT_BUDGET;
  if (!pretty && Buffer.byteLength(text, 'utf8') > budget) {
    const dir = path.join(opts.cwd ?? process.cwd(), '.mcp-watchdog');
    const spillPath = path.join(dir, 'last-run.json');
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(spillPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
      text = `${JSON.stringify(spillStub(value, spillPath, budget))}\n`;
    } catch {
      /* read-only project directory: print the full document rather than lose it */
    }
  }
  write(text);
}
