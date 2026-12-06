import { describe, expect, it } from 'vitest';
import Ajv2020 from 'ajv/dist/2020';
import { findBackwardCompatWitness } from '../../packages/probe-core/src/schema/witness';

const ajv = new Ajv2020({ strict: false });

describe('schema witness independent Ajv2020 oracle', () => {
  it('independently confirms every witness w satisfies oldAccepts && !newAccepts', () => {
    const cases: Array<{
      name: string;
      oldSchema: Record<string, unknown>;
      newSchema: Record<string, unknown>;
      expectVerdict: 'proven_incompatible' | 'unknown';
    }> = [
      {
        name: 'numeric range tightened (min 1000..9000 -> 2000..8000)',
        oldSchema: { type: 'number', minimum: 1000, maximum: 9000 },
        newSchema: { type: 'number', minimum: 2000, maximum: 8000 },
        expectVerdict: 'proven_incompatible',
      },
      {
        name: 'new required property added',
        oldSchema: { type: 'object', properties: { a: { type: 'string' } } },
        newSchema: {
          type: 'object',
          properties: { a: { type: 'string' }, b: { type: 'string' } },
          required: ['b'],
        },
        expectVerdict: 'proven_incompatible',
      },
      {
        name: 'const incompatible with tightened integer minimum',
        oldSchema: { const: 5 },
        newSchema: { type: 'integer', minimum: 10 },
        expectVerdict: 'proven_incompatible',
      },
      {
        name: 'widened numeric range stays unknown (never claims proven_compatible)',
        oldSchema: { type: 'number', minimum: 2000, maximum: 8000 },
        newSchema: { type: 'number', minimum: 1000, maximum: 9000 },
        expectVerdict: 'unknown',
      },
      {
        name: 'unsupported pattern keyword stays unknown',
        oldSchema: { type: 'string', pattern: '^foo' },
        newSchema: { type: 'string', pattern: '^bar' },
        expectVerdict: 'unknown',
      },
    ];

    for (const c of cases) {
      const report = findBackwardCompatWitness(c.oldSchema, c.newSchema);
      expect(report.verdict, c.name).toBe(c.expectVerdict);

      const validateOld = ajv.compile(c.oldSchema);
      const validateNew = ajv.compile(c.newSchema);
      for (const w of report.witnesses) {
        const ajvOld = Boolean(validateOld(w.value));
        const ajvNew = Boolean(validateNew(w.value));
        expect(ajvOld, `${c.name} oldAccepts`).toBe(w.oldAccepts);
        expect(ajvNew, `${c.name} newAccepts`).toBe(w.newAccepts);
        expect(ajvOld && !ajvNew, `${c.name} witness x in L(S_old)\\L(S_new)`).toBe(true);
      }
    }
  });
});
