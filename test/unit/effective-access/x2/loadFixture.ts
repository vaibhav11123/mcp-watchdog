import fs from 'node:fs';
import path from 'node:path';
import type { UnitInput } from '../../../../packages/reliability-bench/src/effectiveAccess/x2/evidence';

/**
 * Development captures (one unit each) with paths moved under /fixture,
 * fixed markers and ids, and tools/list results emptied; every frame the
 * analysis reads is as the recorder wrote it.
 */
export function fixture(name: string): UnitInput {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, 'fixtures', `${name}.json`), 'utf8'),
  ) as UnitInput;
}
