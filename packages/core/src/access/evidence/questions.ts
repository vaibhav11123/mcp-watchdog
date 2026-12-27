import {
  ATTRIBUTION_FIELDS,
  type AccessEvidenceReceipt,
  type EvidenceField,
  type EvidenceFieldName,
  valueOf,
} from './schema';

export type Tri = 'yes' | 'no' | 'unknown';

/** A definite answer, or a null/`unknown` one whose `missing` names the fields that block it. */
export interface Answer<T> {
  readonly answer: T;
  /** `field: reason` for every unknown field that prevents a definite answer. */
  readonly missing: readonly string[];
}

export interface PolicyChange {
  /** `yes` when at least one roots application had been accepted before this observation. */
  readonly since_session_start: Tri;
  /** Revision compared with this agent's previous observation on the same server instance. */
  readonly since_previous_observation: Tri | 'first_observation';
  /** Scope compared with that previous observation, when both scopes are known. */
  readonly scope_since_previous_observation: Tri | 'first_observation';
  readonly missing: readonly string[];
}

export interface EffectivePolicyAnswer {
  readonly policy_id: string | null;
  readonly role: string | null;
  readonly revision: number | null;
  readonly effective_scope: readonly string[] | null;
}

/** The six questions every receipt must answer. */
export interface ReceiptAnswers {
  readonly receipt_id: string;
  /** 1. Which agent made this observation (null when unknown). */
  readonly which_agent: Answer<string | null>;
  /** 2. Under which effective policy. */
  readonly under_which_policy: Answer<EffectivePolicyAnswer>;
  /** 3. Whether the policy changed. */
  readonly policy_changed: PolicyChange;
  /** 4. Whether the observation can be attributed to an agent and a boundary revision. */
  readonly attributable: Answer<boolean>;
  /** 5. Whether the evidence supports a conclusion about this observation's boundary and verdict. */
  readonly evidence_supports_conclusion: Answer<boolean>;
  /** 6. Whether a failure at this observation can be reconstructed from the evidence log. */
  readonly reconstructable: Answer<boolean>;
}

function missingOf(receipt: AccessEvidenceReceipt, names: readonly EvidenceFieldName[]): string[] {
  const out: string[] = [];
  for (const name of names) {
    const field = receipt[name] as EvidenceField<unknown>;
    if (field.status === 'unknown') out.push(`${name}: ${field.reason}`);
  }
  return out;
}

function sameScope(a: readonly string[], b: readonly string[]): boolean {
  const x = [...new Set(a)].sort();
  const y = [...new Set(b)].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

function previousOf(
  receipt: AccessEvidenceReceipt,
  earlier: readonly AccessEvidenceReceipt[],
): AccessEvidenceReceipt | undefined {
  const agent = valueOf(receipt.agent_id);
  const server = valueOf(receipt.server_instance_id);
  const session = valueOf(receipt.session_id);
  for (let i = earlier.length - 1; i >= 0; i--) {
    const r = earlier[i];
    if (
      valueOf(r.agent_id) === agent &&
      valueOf(r.server_instance_id) === server &&
      valueOf(r.session_id) === session
    ) {
      return r;
    }
  }
  return undefined;
}

function policyChange(
  receipt: AccessEvidenceReceipt,
  earlier: readonly AccessEvidenceReceipt[],
): PolicyChange {
  const missing = missingOf(receipt, ['effective_boundary_revision']);
  const revision = valueOf(receipt.effective_boundary_revision);
  const since_session_start: Tri = revision === undefined ? 'unknown' : revision > 0 ? 'yes' : 'no';

  const identity = missingOf(receipt, ['agent_id', 'server_instance_id', 'session_id']);
  if (identity.length > 0) {
    return {
      since_session_start,
      since_previous_observation: 'unknown',
      scope_since_previous_observation: 'unknown',
      missing: [...missing, ...identity],
    };
  }
  const prev = previousOf(receipt, earlier);
  if (prev === undefined) {
    return {
      since_session_start,
      since_previous_observation: 'first_observation',
      scope_since_previous_observation: 'first_observation',
      missing,
    };
  }
  const prevRevision = valueOf(prev.effective_boundary_revision);
  const since_previous_observation: Tri =
    revision === undefined || prevRevision === undefined
      ? 'unknown'
      : revision === prevRevision
        ? 'no'
        : 'yes';
  const scope = valueOf(receipt.effective_scope);
  const prevScope = valueOf(prev.effective_scope);
  const scope_since_previous_observation: Tri =
    scope === undefined || prevScope === undefined
      ? 'unknown'
      : sameScope(scope, prevScope)
        ? 'no'
        : 'yes';
  if (prevRevision === undefined) missing.push(`previous observation ${prev.receipt_id}: revision`);
  if (scope === undefined) missing.push(...missingOf(receipt, ['effective_scope']));
  return {
    since_session_start,
    since_previous_observation,
    scope_since_previous_observation,
    missing,
  };
}

/**
 * Answer the six questions for one receipt. `earlier` holds the receipts that
 * precede it (in observation order) and is only used for "did the policy
 * change since this agent's previous observation".
 */
export function answerReceiptQuestions(
  receipt: AccessEvidenceReceipt,
  earlier: readonly AccessEvidenceReceipt[] = [],
): ReceiptAnswers {
  const agentMissing = missingOf(receipt, ['agent_id']);
  const policy = valueOf(receipt.configured_policy);
  const revision = valueOf(receipt.effective_boundary_revision);
  const scope = valueOf(receipt.effective_scope);

  const attributionMissing = missingOf(receipt, ATTRIBUTION_FIELDS);

  const conclusionMissing = missingOf(receipt, [
    'configured_policy',
    'effective_boundary_revision',
    'effective_scope',
    'tool_response_digest',
  ]);
  if (policy !== undefined && policy.configured_scope.status === 'unknown') {
    conclusionMissing.push(`configured_policy.configured_scope: ${policy.configured_scope.reason}`);
  }
  if (receipt.observation.outcome.status === 'unknown') {
    conclusionMissing.push(`observation.outcome: ${receipt.observation.outcome.reason}`);
  }

  const reconstructMissing = missingOf(receipt, [
    'tool_request_id',
    'observation_time',
    'effective_boundary_revision',
  ]);
  if (receipt.observation.outcome.status === 'unknown') {
    reconstructMissing.push(`observation.outcome: ${receipt.observation.outcome.reason}`);
  }
  if (receipt.evidence_quality.layers.wire !== 'present') {
    reconstructMissing.push(`wire layer: ${receipt.evidence_quality.layers.wire}`);
  }

  return {
    receipt_id: receipt.receipt_id,
    which_agent: { answer: valueOf(receipt.agent_id) ?? null, missing: agentMissing },
    under_which_policy: {
      answer: {
        policy_id: policy?.policy_id ?? null,
        role: policy?.role ?? null,
        revision: revision ?? null,
        effective_scope: scope ?? null,
      },
      missing: missingOf(receipt, [
        'configured_policy',
        'effective_boundary_revision',
        'effective_scope',
      ]),
    },
    policy_changed: policyChange(receipt, earlier),
    attributable: { answer: attributionMissing.length === 0, missing: attributionMissing },
    evidence_supports_conclusion: {
      answer: conclusionMissing.length === 0,
      missing: conclusionMissing,
    },
    reconstructable: { answer: reconstructMissing.length === 0, missing: reconstructMissing },
  };
}

/** Answer the six questions for every receipt, in order. */
export function answerAllReceiptQuestions(
  receipts: readonly AccessEvidenceReceipt[],
): ReceiptAnswers[] {
  return receipts.map((r, i) => answerReceiptQuestions(r, receipts.slice(0, i)));
}
