/**
 * Swarm verify. Importable without the vscode module.
 * Fail closed on unsupported claims, reused confirmation seeds, mixed-machine
 * curves, mislabelled pilots, impossibility claims, and simulation labelled as
 * a runtime finding. Authentic failed runs stay visible.
 *
 * `machineId` is a label. Same machine is judged on recorded machine
 * identities: two different proven identities are mixed, and a same-machine
 * claim over any unproven identity is rejected.
 */

import { isMachineIdentity, seriesRelation } from './machineIdentity';
import {
  confirmationSeedDiffers,
  negativeResultVisible,
  simulationLabelAllowed,
  singleMachineSeries,
} from './oracleChecks';

export interface VerifyClaim {
  id: string;
  status: string;
  statement?: string;
  runIds?: string[];
  metricSource?: string;
  generator?: string;
  sameMachine?: boolean;
}

export interface VerifyPacket {
  runId: string;
  machineId: string;
  kind: string;
  label: string;
  verdict: string;
  discoverySeed?: number;
  confirmationSeed?: number;
  source?: string;
  machineIdentity?: unknown;
  sameMachineClaimed?: boolean;
}

export interface VerifyCurve {
  id?: string;
  machineIds: string[];
  machineIdentities?: unknown[];
  sameMachineClaimed?: boolean;
}

export interface VerifyInput {
  claims: VerifyClaim[];
  packets: VerifyPacket[];
  ledgerRunIds: string[];
  curves: VerifyCurve[];
  texts: string[];
}

export interface VerifyResult {
  ok: boolean;
  reasons: string[];
  visibleFailedRunIds: string[];
}

const CANNOT_FAIL =
  /\b(claude|codex|gemini(?:\s+cli)?|acyclic)\b[\s\S]{0,80}\bcannot fail\b|\btesting proved\b[\s\S]{0,80}\bcannot fail\b|\bcannot fail\b[\s\S]{0,40}\b(claude|codex|gemini|acyclic)\b/i;

const PILOT_GENERAL =
  /\bpilot\b[\s\S]{0,80}\bgeneral effectiveness\b|\bgeneral effectiveness\b[\s\S]{0,80}\bpilot\b/i;

function claimSupportedWithoutEvidence(claim: VerifyClaim, packetIds: Set<string>): boolean {
  if (claim.status !== 'supported') {
    return false;
  }
  if (!Array.isArray(claim.runIds) || claim.runIds.length === 0) {
    return true;
  }
  if (claim.runIds.some((runId) => !packetIds.has(runId))) {
    return true;
  }
  if (claim.metricSource === 'hand_typed' || claim.metricSource === 'hand-typed') {
    return true;
  }
  if (claim.metricSource !== undefined && claim.metricSource !== 'generated') {
    return true;
  }
  if (claim.generator === undefined || claim.generator.trim() === '') {
    return true;
  }
  return false;
}

export function verifySwarm(input: VerifyInput): VerifyResult {
  const reasons: string[] = [];
  const packetIds = new Set(input.packets.map((packet) => packet.runId));
  const visibleFailedRunIds = input.packets
    .filter((packet) => packet.verdict === 'FAIL' || packet.verdict === 'INCONCLUSIVE')
    .map((packet) => packet.runId)
    .filter((runId) => input.ledgerRunIds.includes(runId));

  for (const claim of input.claims) {
    if (claimSupportedWithoutEvidence(claim, packetIds)) {
      reasons.push(`unsupported claim ${claim.id}`);
    }
    if (claim.status === 'supported' && Array.isArray(claim.runIds)) {
      const machines = claim.runIds
        .map((runId) => input.packets.find((packet) => packet.runId === runId)?.machineId)
        .filter((machineId): machineId is string => typeof machineId === 'string');
      if (!singleMachineSeries(machines)) {
        reasons.push(`unsupported claim ${claim.id}: mixed-machine series`);
      }
      const identities = claim.runIds.map(
        (runId) => input.packets.find((packet) => packet.runId === runId)?.machineIdentity,
      );
      const relation = seriesRelation(identities);
      if (relation === 'different') {
        reasons.push(`unsupported claim ${claim.id}: mixed machine identities`);
      }
      if (claim.sameMachine === true && relation !== 'same') {
        reasons.push(
          `unsupported claim ${claim.id}: same machine claimed with ${relation} machine identity`,
        );
      }
      const inconclusive = claim.runIds.filter(
        (runId) =>
          input.packets.find((packet) => packet.runId === runId)?.verdict === 'INCONCLUSIVE',
      );
      if (inconclusive.length > 0) {
        reasons.push(
          `unsupported claim ${claim.id}: cites inconclusive run ${inconclusive.join(', ')}`,
        );
      }
    }
  }

  for (const packet of input.packets) {
    if (
      packet.discoverySeed !== undefined &&
      packet.confirmationSeed !== undefined &&
      !confirmationSeedDiffers(packet.discoverySeed, packet.confirmationSeed)
    ) {
      reasons.push(`discovery seed reused as confirmation seed for ${packet.runId}`);
    }
    if (packet.sameMachineClaimed === true && !isMachineIdentity(packet.machineIdentity)) {
      reasons.push(`run ${packet.runId} claims the same machine with an unproven identity`);
    }
    if (packet.source === 'simulateProtocolTrace' && packet.label === 'runtime') {
      reasons.push(`simulateProtocolTrace result labelled as a runtime finding: ${packet.runId}`);
    }
    if (packet.kind === 'simulation' && !simulationLabelAllowed(packet.kind, packet.label)) {
      reasons.push(`simulation labelled as runtime: ${packet.runId}`);
    }
    if (
      (packet.verdict === 'FAIL' || packet.verdict === 'INCONCLUSIVE') &&
      !negativeResultVisible(
        packet.verdict,
        input.ledgerRunIds.includes(packet.runId) ? [packet.runId] : [],
      )
    ) {
      reasons.push(`authentic failed run ${packet.runId} is not visible in the ledger`);
    }
  }

  for (const curve of input.curves) {
    const label = curve.id === undefined ? '' : ` ${curve.id}`;
    if (!singleMachineSeries(curve.machineIds)) {
      reasons.push(`mixed-machine curve${label}`);
    }
    const identities = curve.machineIdentities ?? [];
    const relation = seriesRelation(identities);
    if (relation === 'different') {
      reasons.push(`mixed-machine curve${label}: machine identities differ`);
    }
    if (curve.sameMachineClaimed === true && relation !== 'same') {
      reasons.push(`curve${label} claims the same machine with ${relation} machine identity`);
    }
  }

  for (const text of input.texts) {
    if (
      PILOT_GENERAL.test(text) &&
      !/\bnot a general effectiveness\b/i.test(text) &&
      !/\bcannot become a general effectiveness\b/i.test(text)
    ) {
      reasons.push('pilot labelled as a general effectiveness result');
    }
    if (
      CANNOT_FAIL.test(text) &&
      !/\b(not a proof|does not prove|cannot prove|do not prove|do not claim)\b/i.test(text)
    ) {
      reasons.push('claim that testing proved a third-party runtime cannot fail');
    }
  }

  return {
    ok: reasons.length === 0,
    reasons,
    visibleFailedRunIds,
  };
}
