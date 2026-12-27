/**
 * Lives in packages/core; this path stays for existing lab importers and adds
 * the machine's boot and machine ids to the live redaction context.
 */
import {
  liveRedactionContext as coreLiveRedactionContext,
  type RedactionContext,
} from '../../../core/src/redact/publicOutput';
import { readMachineIdentity } from '../swarm/machineIdentity';

export * from '../../../core/src/redact/publicOutput';

/** Redaction context for the machine running this process. */
export function liveRedactionContext(workspaceRoots: readonly string[] = []): RedactionContext {
  return coreLiveRedactionContext(workspaceRoots, readMachineIdentity);
}
