import type {
  CompletionRequirementV1,
  ObjectiveSubjectV1,
} from '@block-agent/core/runtime/execution_contract.js';

import type { AttestedEvidenceV1 } from './model.js';

export interface MechanicalCompletionMatchInputV1 {
  readonly evidence: AttestedEvidenceV1;
  readonly requirement: CompletionRequirementV1;
  readonly objective_subject: ObjectiveSubjectV1;
  readonly admitted_source_revision: number;
  readonly active_run_id: string | undefined;
  readonly contract_delivery_binding_ref: string | undefined;
  readonly run_delivery_binding_ref: string | undefined;
}

/** Pure matching over normalized, immutable kernel values; it grants no authority. */
export function matchesCompletionRequirementMechanically(
  input: Readonly<MechanicalCompletionMatchInputV1>,
): boolean {
  const {
    evidence,
    requirement,
    objective_subject: objectiveSubject,
    admitted_source_revision: admittedRevision,
    active_run_id: activeRunId,
    contract_delivery_binding_ref: contractDeliveryBinding,
    run_delivery_binding_ref: runDeliveryBinding,
  } = input;
  const deliveryMatches = requirement.kind !== 'delivery_receipt'
    || (contractDeliveryBinding !== undefined
      && runDeliveryBinding !== undefined
      && contractDeliveryBinding === runDeliveryBinding
      && evidence.attested_state.kind === 'delivered'
      && evidence.attested_state.delivery_binding_ref === contractDeliveryBinding);
  return deliveryMatches
    && activeRunId !== undefined
    && evidence.run_id === activeRunId
    && evidence.requirement_id === requirement.requirement_id
    && evidence.kind === requirement.kind
    && sameSubject(evidence.subject, objectiveSubject)
    && sameSubject(evidence.subject, requirement.subject)
    && evidence.source_revision >= requirement.minimum_source_revision
    && evidence.source_revision <= admittedRevision
    && requirement.trusted_issuers.includes(evidence.verifier_id)
    && (requirement.expected_state === undefined
      || evidence.attested_state.state === requirement.expected_state);
}

function sameSubject(left: ObjectiveSubjectV1, right: ObjectiveSubjectV1): boolean {
  return left.authority === right.authority
    && left.organization_id === right.organization_id
    && left.object_type === right.object_type
    && left.object_id === right.object_id;
}
