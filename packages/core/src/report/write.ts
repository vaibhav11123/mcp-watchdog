/** Writes a built report to disk, and checks a written one against its manifest. */

import fs from 'node:fs';
import path from 'node:path';
import { sri, type BuiltReport } from './build';
import { REPORT_FILES, REPORT_SCHEMA, type ReportFile, type ReportManifest } from './schema';

/** Writes every report file and `manifest.json` into `dir`, creating it. Other files are left alone. */
export function writeReport(dir: string, built: BuiltReport): string[] {
  fs.mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const file of REPORT_FILES) {
    const p = path.join(dir, file);
    fs.writeFileSync(p, built.files[file]);
    written.push(p);
  }
  const manifest = path.join(dir, 'manifest.json');
  fs.writeFileSync(manifest, built.manifestText);
  written.push(manifest);
  return written;
}

export interface ReportCheck {
  readonly ok: boolean;
  readonly profile: ReportManifest['profile'] | null;
  readonly problems: ReadonlyArray<{ readonly file: string; readonly problem: string }>;
}

/** Every file the manifest lists exists with the recorded size and sha256. */
export function checkReport(dir: string): ReportCheck {
  let manifest: ReportManifest;
  try {
    manifest = JSON.parse(
      fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'),
    ) as ReportManifest;
  } catch (err) {
    return {
      ok: false,
      profile: null,
      problems: [{ file: 'manifest.json', problem: (err as Error).message }],
    };
  }
  if (manifest.schema !== REPORT_SCHEMA) {
    return {
      ok: false,
      profile: null,
      problems: [{ file: 'manifest.json', problem: `schema is not ${REPORT_SCHEMA}` }],
    };
  }
  const problems: Array<{ file: string; problem: string }> = [];
  const listed = new Set<string>(manifest.files.map((f) => f.path));
  for (const file of REPORT_FILES) {
    if (!listed.has(file)) problems.push({ file, problem: 'not listed in manifest.json' });
  }
  for (const entry of manifest.files) {
    const file: ReportFile = entry.path;
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, file), 'utf8');
    } catch {
      problems.push({ file, problem: 'missing' });
      continue;
    }
    if (Buffer.byteLength(text, 'utf8') !== entry.bytes) {
      problems.push({ file, problem: 'size differs from manifest.json' });
    } else if (sri(text) !== entry.sha256) {
      problems.push({ file, problem: 'sha256 differs from manifest.json' });
    }
  }
  return { ok: problems.length === 0, profile: manifest.profile, problems };
}
