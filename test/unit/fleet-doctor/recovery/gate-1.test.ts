import { describe, it } from 'vitest';
import { GATE_TIMEOUT_MS, gateChunk } from './gate';

describe('FD-13 gate, schedules chunk 1 of 4', () => {
  it(
    'incremental equals full recomputation; no invalid reuse; every edge case reached',
    () => {
      gateChunk(0);
    },
    GATE_TIMEOUT_MS,
  );
});
