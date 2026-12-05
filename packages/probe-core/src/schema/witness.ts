/**
 * Schema compatibility witnesses.
 * Counterexample for backward-incompatible input change:
 *   x ∈ L(S_old) \ L(S_new)
 * Failure to find a witness ≠ proof of compatibility.
 */

export type WitnessVerdict =
  | 'proven_incompatible'
  | 'proven_compatible_fragment'
  | 'unknown';

export interface SchemaWitness {
  path: string;
  value: unknown;
  oldAccepts: boolean;
  newAccepts: boolean;
}

export interface WitnessReport {
  verdict: WitnessVerdict;
  witnesses: SchemaWitness[];
  note: string;
}

type JsonSchema = Record<string, unknown>;

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Minimal independent validator for common JSON Schema fragments (type/enum/required/minimum/maximum). */
export function validateFragment(schema: JsonSchema | undefined, value: unknown): boolean {
  if (!schema || typeof schema !== 'object') return true;
  const t = schema.type;
  if (t === 'object') {
    if (!isObject(value)) return false;
    const req = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    for (const k of req) {
      if (!(k in value)) return false;
    }
    const props = isObject(schema.properties) ? schema.properties : {};
    for (const [k, sub] of Object.entries(props)) {
      if (k in value && isObject(sub) && !validateFragment(sub, value[k])) return false;
    }
    return true;
  }
  if (t === 'number' || t === 'integer') {
    if (typeof value !== 'number' || (t === 'integer' && !Number.isInteger(value))) return false;
    if (typeof schema.minimum === 'number' && value < schema.minimum) return false;
    if (typeof schema.maximum === 'number' && value > schema.maximum) return false;
    return true;
  }
  if (t === 'string') {
    if (typeof value !== 'string') return false;
    if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return false;
    return true;
  }
  if (t === 'boolean') return typeof value === 'boolean';
  if (t === 'array') return Array.isArray(value);
  return true;
}

/**
 * Search for a simple counterexample when new schema tightens numeric range or required props.
 * Returns unknown when the fragment is outside the supported analyzer.
 */
export function findBackwardCompatWitness(
  oldSchema: JsonSchema | undefined,
  newSchema: JsonSchema | undefined,
): WitnessReport {
  if (!oldSchema || !newSchema) {
    return {
      verdict: 'unknown',
      witnesses: [],
      note: 'Missing schema — cannot prove compatibility',
    };
  }

  const witnesses: SchemaWitness[] = [];

  // Numeric range shrink: pick midpoint outside new but inside old.
  if (
    (oldSchema.type === 'number' || oldSchema.type === 'integer') &&
    (newSchema.type === 'number' || newSchema.type === 'integer')
  ) {
    const oMin = typeof oldSchema.minimum === 'number' ? oldSchema.minimum : Number.NEGATIVE_INFINITY;
    const oMax = typeof oldSchema.maximum === 'number' ? oldSchema.maximum : Number.POSITIVE_INFINITY;
    const nMin = typeof newSchema.minimum === 'number' ? newSchema.minimum : Number.NEGATIVE_INFINITY;
    const nMax = typeof newSchema.maximum === 'number' ? newSchema.maximum : Number.POSITIVE_INFINITY;
    const candidates = [oMin, oMax, nMin - 1, nMax + 1].filter((x) => Number.isFinite(x));
    for (const c of candidates) {
      const oldOk = validateFragment(oldSchema, c);
      const newOk = validateFragment(newSchema, c);
      if (oldOk && !newOk) {
        witnesses.push({ path: '$', value: c, oldAccepts: true, newAccepts: false });
      }
    }
  }

  // Required property added
  const oldReq = new Set(Array.isArray(oldSchema.required) ? (oldSchema.required as string[]) : []);
  const newReq = Array.isArray(newSchema.required) ? (newSchema.required as string[]) : [];
  for (const k of newReq) {
    if (!oldReq.has(k)) {
      const value = {};
      const oldOk = validateFragment(oldSchema, value);
      const newOk = validateFragment(newSchema, value);
      if (oldOk && !newOk) {
        witnesses.push({ path: `$.${k}`, value, oldAccepts: true, newAccepts: false });
      }
    }
  }

  if (witnesses.length) {
    // Independently re-validate every witness
    for (const w of witnesses) {
      if (validateFragment(oldSchema, w.value) !== w.oldAccepts) {
        return {
          verdict: 'unknown',
          witnesses: [],
          note: 'Witness failed independent old-schema validation',
        };
      }
      if (validateFragment(newSchema, w.value) !== w.newAccepts) {
        return {
          verdict: 'unknown',
          witnesses: [],
          note: 'Witness failed independent new-schema validation',
        };
      }
    }
    return {
      verdict: 'proven_incompatible',
      witnesses,
      note: 'Found x ∈ L(S_old) \\ L(S_new)',
    };
  }

  // Supported fragment with no counterexample found — NOT a full proof.
  if (oldSchema.type && newSchema.type) {
    return {
      verdict: 'unknown',
      witnesses: [],
      note: 'No counterexample found in supported fragment — not proof of compatibility',
    };
  }

  return {
    verdict: 'unknown',
    witnesses: [],
    note: 'Unsupported schema fragment',
  };
}
