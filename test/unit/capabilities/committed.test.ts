import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  deriveCapabilityManifest,
  serializeCapabilityManifest,
} from '../../../packages/core/src/capabilities/derive';
import {
  collectFacts,
  MANIFEST_PATH,
  ROOT,
  statusChanges,
  readCommitted,
} from '../../../scripts/capabilities';

// Rebuilds both bundles in memory and runs the CLI's --help. The VSIX file list is taken from
// the committed manifest here (no network); CI's lint job re-lists it with vsce.
describe('committed capabilities.json', () => {
  it('matches what the current sources derive', async () => {
    const facts = await collectFacts(ROOT, { kind: 'committed' });
    const { manifest, errors } = deriveCapabilityManifest(facts);
    expect(errors).toEqual([]);
    const committed = fs.readFileSync(path.join(ROOT, MANIFEST_PATH), 'utf8');
    const fresh = serializeCapabilityManifest(manifest);
    if (fresh !== committed) {
      throw new Error(
        `${MANIFEST_PATH} is stale; run npm run build && npm run capabilities.\n` +
          statusChanges(readCommitted(), manifest).join('\n'),
      );
    }
  }, 120_000);
});
