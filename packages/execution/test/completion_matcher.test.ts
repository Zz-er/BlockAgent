import { describe, expect, it } from 'vitest';

import type { CompletionRequirementV1, ObjectiveSubjectV1 } from '@block-agent/core/runtime/execution_contract.js';
import {
  matchesCompletionRequirementMechanically,
  type MechanicalCompletionMatchInputV1,
} from '../src/completion_matcher.js';
import { immutableClone, type AttestedEvidenceV1 } from '../src/model.js';

const SHA = 'a'.repeat(64);
const SUBJECT: ObjectiveSubjectV1 = immutableClone({
  authority: 'oa',
  organization_id: 'organization-1',
  object_type: 'message',
  object_id: 'message-1',
});
const REQUIREMENT: CompletionRequirementV1 = immutableClone({
  requirement_id: 'delivery-1',
  kind: 'delivery_receipt',
  subject: SUBJECT,
  minimum_source_revision: 3,
  trusted_issuers: ['delivery-verifier'],
  expected_state: 'sent',
});
const EVIDENCE: AttestedEvidenceV1 = immutableClone({
  version: 1,
  evidence_id: 'evidence-1',
  objective_id: 'objective-1',
  run_id: 'run-1',
  call_id: 'call-1',
  requirement_id: 'delivery-1',
  kind: 'delivery_receipt',
  subject: SUBJECT,
  source_revision: 3,
  verifier_id: 'delivery-verifier',
  fingerprint_domain: 'delivery-resolver',
  fingerprint_version: 1,
  fingerprint_sha256: SHA,
  proof_key: 'delivery:receipt-1',
  attested_state: {
    kind: 'delivered',
    state: 'sent',
    delivery_binding_ref: 'binding-1',
  },
  source: {
    event_id: 'delivery-event-1',
    journal_seq: 2,
    event_family: 'delivery.receipt_committed',
    receipt_id: 'receipt-1',
  },
  authority_fingerprint_sha256: SHA,
  journal_seq: 3,
});

function input(
  overrides: Partial<MechanicalCompletionMatchInputV1> = {},
): MechanicalCompletionMatchInputV1 {
  return immutableClone({
    evidence: EVIDENCE,
    requirement: REQUIREMENT,
    objective_subject: SUBJECT,
    admitted_source_revision: 3,
    active_run_id: 'run-1',
    contract_delivery_binding_ref: 'binding-1',
    run_delivery_binding_ref: 'binding-1',
    ...overrides,
  });
}

describe('matchesCompletionRequirementMechanically delivery binding', () => {
  it('accepts matching evidence, live contract, and active Run binding', () => {
    expect(matchesCompletionRequirementMechanically(input())).toBe(true);
  });

  it('rejects a changed evidence binding', () => {
    expect(matchesCompletionRequirementMechanically(input({
      evidence: immutableClone({
        ...EVIDENCE,
        attested_state: {
          ...EVIDENCE.attested_state,
          delivery_binding_ref: 'binding-other',
        },
      }),
    }))).toBe(false);
  });

  it('rejects a changed contract binding', () => {
    expect(matchesCompletionRequirementMechanically(input({
      contract_delivery_binding_ref: 'binding-other',
    }))).toBe(false);
  });

  it('rejects a changed active Run binding', () => {
    expect(matchesCompletionRequirementMechanically(input({
      run_delivery_binding_ref: 'binding-other',
    }))).toBe(false);
  });
});
