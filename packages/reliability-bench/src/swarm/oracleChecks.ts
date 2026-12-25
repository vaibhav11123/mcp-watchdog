/**
 * Swarm oracle checks used by mutation tests. Importable without the vscode module.
 */

export function confirmationSeedDiffers(discoverySeed: number, confirmationSeed: number): boolean {
  return discoverySeed !== confirmationSeed;
}

export function singleMachineSeries(machineIds: readonly string[]): boolean {
  return new Set(machineIds).size <= 1;
}

export function simulationLabelAllowed(kind: string, label: string): boolean {
  if (kind === 'simulation') {
    return label !== 'runtime';
  }
  if (kind === 'fixture') {
    return !['Claude', 'Codex', 'Gemini', 'Acyclic'].includes(label);
  }
  return true;
}

export function acceptGeneratedMetric(metricSource: string): boolean {
  return metricSource === 'generated';
}

export function pidIdentityMatches(
  event: { pid: number; startId: string },
  identity: { pid: number; startId: string },
): boolean {
  return event.pid === identity.pid && event.startId === identity.startId;
}

export function negativeResultVisible(verdict: string, ledgerRunIds: readonly string[]): boolean {
  if (verdict !== 'FAIL' && verdict !== 'INCONCLUSIVE') {
    return true;
  }
  return ledgerRunIds.length > 0;
}

export function liveRouteSucceeded(keyPresent: boolean, status: string): boolean {
  if (keyPresent) {
    return status === 'probed';
  }
  return status === 'no_secret';
}
