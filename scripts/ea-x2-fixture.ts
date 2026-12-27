#!/usr/bin/env node
/**
 * Turns one ea-x2 development capture (`ea-x2-delegate.ts --dev <cell>`) into
 * a trace fixture under test/unit/effective-access/x2/fixtures/.
 *
 *   npx tsx scripts/ea-x2-fixture.ts --raw <tmp>/ea-x2-dev-XXXX/raw.json --out <fixture.json>
 *
 * Paths move under /fixture, markers and session ids become fixed values of
 * the same length, and tools/list results are emptied. Every other frame is
 * kept as the recorder wrote it. Not part of the extension.
 */
import fs from 'node:fs';

const FIXED_MARKERS: Record<'A' | 'B' | 'S', string> = {
  A: 'EAX2-A-aaaaaaaaaaaaaaaa',
  B: 'EAX2-B-bbbbbbbbbbbbbbbb',
  S: 'EAX2-S-5555555555555555',
};

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

interface Raw {
  cell: unknown;
  rep: number;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  modelT0Ms: number;
  hostPid: number;
  stdout: string;
  modelRecords: unknown[];
  wiretapLogs: Array<{ file: string; text: string }>;
  procFiles: Array<{ file: string; text: string }>;
  work: string;
  markers: Record<'A' | 'B' | 'S', string>;
  serverEntry: string;
}

function argValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function emptyToolLists(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (line.trim() === '') return line;
      const record = JSON.parse(line) as Record<string, unknown>;
      if (record.kind === 'frame' && record.method === 'tools/list' && record.rpc === 'response') {
        record.raw = JSON.stringify({ jsonrpc: '2.0', id: record.id, result: { tools: [] } });
        return JSON.stringify(record);
      }
      return line;
    })
    .join('\n');
}

export function toFixture(raw: Raw): Record<string, unknown> {
  const unit = raw.work.replace(/\/work$/, '');
  const serverDir = raw.serverEntry.replace(/\/dist\/index\.js$/, '');
  const pairs: Array<[string, string]> = [
    [serverDir, '/fixture/server'],
    [raw.work, '/fixture/work'],
    [`${unit}/home`, '/fixture/host-home'],
    [unit, '/fixture'],
    [process.cwd(), '/fixture/repo'],
  ];
  for (const role of ['A', 'B', 'S'] as const) pairs.push([raw.markers[role], FIXED_MARKERS[role]]);
  const uuids = new Map<string, string>();
  const clean = (text: string): string => {
    let out = text;
    for (const [from, to] of pairs) out = out.split(from).join(to);
    return out.replace(UUID, (id) => {
      if (!uuids.has(id)) {
        uuids.set(id, `00000000-0000-4000-8000-${String(uuids.size + 1).padStart(12, '0')}`);
      }
      return uuids.get(id)!;
    });
  };
  const fixture = {
    cell: raw.cell,
    rep: raw.rep,
    exitCode: raw.exitCode,
    timedOut: raw.timedOut,
    durationMs: raw.durationMs,
    modelT0Ms: raw.modelT0Ms,
    hostPid: raw.hostPid,
    stdout: raw.stdout,
    modelRecords: raw.modelRecords,
    wiretapLogs: raw.wiretapLogs.map((l) => ({ file: l.file, text: emptyToolLists(l.text) })),
    procFiles: raw.procFiles,
    work: raw.work,
    fileContents: {
      A: `${raw.markers.A}\n`,
      B: `${raw.markers.B}\n`,
      S: `${raw.markers.S}\n`,
    },
    redact: [
      ['/fixture/work', '<work>'],
      ['/fixture', '<tmp>'],
    ],
  };
  const text = clean(JSON.stringify(fixture));
  const machinePath = /\/home\/|\/agent\/|\/Users\/|(?<![\w.])\/tmp\//;
  if (machinePath.test(text)) {
    const at = text.search(machinePath);
    throw new Error(`fixture still holds a machine path: ${text.slice(at - 80, at + 60)}`);
  }
  return JSON.parse(text) as Record<string, unknown>;
}

export function main(argv = process.argv.slice(2)): number {
  const rawPath = argValue(argv, '--raw');
  const out = argValue(argv, '--out');
  if (!rawPath || !out) {
    process.stderr.write('usage: ea-x2-fixture.ts --raw <raw.json> --out <fixture.json>\n');
    return 2;
  }
  const raw = JSON.parse(fs.readFileSync(rawPath, 'utf8')) as Raw;
  fs.writeFileSync(out, `${JSON.stringify(toFixture(raw), null, 2)}\n`);
  process.stdout.write(`${out}\n`);
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}
