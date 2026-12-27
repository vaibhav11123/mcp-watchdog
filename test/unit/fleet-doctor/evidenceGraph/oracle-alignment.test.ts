import { describe, expect, it } from 'vitest';
import {
  CLAIM_SUBJECT,
  KIND_FLOOR,
  fromProcessRecord,
  type ProcessRecord,
} from '../../../../packages/reliability-bench/src/fleetDoctor/evidenceGraph';
import {
  CLAIM_DIMENSION,
  OBSERVATION_DEPENDS_ON,
  type ControllerEvent,
} from '../../../../packages/reliability-bench/src/fleetDoctor/oracle/history';

describe('engine tables agree with the FD-06 oracle', () => {
  it('kind floor equals the oracle dependency table', () => {
    expect(KIND_FLOOR).toEqual(OBSERVATION_DEPENDS_ON);
  });

  it('claim subject dimensions equal the oracle claim dimensions', () => {
    expect(CLAIM_SUBJECT).toEqual(CLAIM_DIMENSION);
  });

  it('a fleet-controller-event/v1 process record maps to a lifecycle event keyed events#<seq>', () => {
    const record: Extract<ControllerEvent, { kind: 'process' }> = {
      schema: 'fleet-controller-event/v1',
      seq: 41,
      t_ms: 512.25,
      kind: 'process',
      connection_id: 'c03',
      server_instance_id: 'c03#g2',
      event: 'spawn_failed',
      exit_code: 1,
      signal: null,
    };
    const asRecord: ProcessRecord = record;
    expect(fromProcessRecord(asRecord)).toEqual({
      kind: 'exit',
      event_id: 'events#41',
      connection_id: 'c03',
      at_ms: 512.25,
      server_instance_id: 'c03#g2',
    });
    expect(fromProcessRecord({ ...record, event: 'spawned' }).kind).toBe('spawn');
  });
});
