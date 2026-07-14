import type {
  CommandReceipt,
  CompletionContractV1,
  CompletionRequirementV1,
  ObjectiveAdmissionV1,
  ObjectiveSubjectV1,
  InvocationEnvelopeV1,
  ProposedCall,
  ProposedTurn,
  GenerationContextCommitV1,
  DeliveryReceiptV1,
} from '@block-agent/core/runtime/execution_contract.js';
import type { ManagedCommandDeclaration } from '@block-agent/core/app/types.js';
import { matchesCompletionRequirementMechanically } from './completion_matcher.js';

export const EXECUTION_FORMAT_VERSION = { major: 1, minor: 8 } as const;

export type ObjectiveState =
  | 'accepted'
  | 'running'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'cancelled';

export type RunState =
  | 'running'
  | 'paused'
  | 'uncertain'
  | 'awaiting_delivery'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'cancelled';

export type StopReason =
  | 'completed'
  | 'yielded'
  | 'max_turns'
  | 'max_commands'
  | 'deadline_exceeded'
  | 'no_progress'
  | 'approval_required'
  | 'command_uncertain'
  | 'delivery_failed'
  | 'provider_failed'
  | 'permission_denied'
  | 'authorization_revoked'
  | 'recovery_failed'
  | 'internal_error'
  | 'cancelled';

export interface ObjectiveRecord {
  objective_id: string;
  canonical_key: string;
  subject: ObjectiveSubjectV1;
  admitted_source_revision: number;
  completion: CompletionContractV1;
  state: ObjectiveState;
  active_run_id?: string;
  terminal_run_id?: string;
}

export interface TriggerRecord {
  trigger_id: string;
  delivery_dedupe_key: string;
  objective_id: string;
  source_revision: number;
  status: 'accepted' | 'stale';
  delivery_binding_ref?: string;
  termination_intent?: 'cancel';
}

export interface RunRecord {
  run_id: string;
  objective_id: string;
  trigger_id: string;
  delivery_binding_ref?: string;
  state: RunState;
  authorization_epoch: number;
  turn_count: number;
  command_count: number;
  started_at: string;
  deadline_at: string;
  stop_reason?: StopReason;
  objective_disposition?: 'terminal' | 'retryable';
  termination_intent?: {
    readonly action: 'cancel' | 'revoke' | 'deadline';
    readonly request_id: string;
    readonly reason: string;
  };
  /** V1 run.started begins at cursor 0; recovery may only advance it in later recovery events. */
  recovery_cursor: number;
}

export interface ObjectiveAdmittedEvent {
  type: 'objective.admitted';
  objective: ObjectiveRecord;
  trigger: TriggerRecord;
  admission: ObjectiveAdmissionV1;
}

export interface TriggerAcceptedEvent {
  type: 'trigger.accepted';
  trigger: TriggerRecord;
  admission: ObjectiveAdmissionV1;
  completion: CompletionContractV1;
}

export interface RunStartedEvent {
  type: 'run.started';
  run: RunRecord;
  authority_fingerprint_sha256?: string;
}

export interface RunTerminalEvent {
  type: 'run.terminal';
  run_id: string;
  state: Extract<RunState, 'completed' | 'failed' | 'blocked' | 'cancelled'>;
  stop_reason: StopReason;
  objective_disposition: 'terminal' | 'retryable';
  authority_fingerprint_sha256?: string;
}

export interface ObjectiveTerminalEvent {
  type: 'objective.terminal';
  objective_id: string;
  state: Extract<ObjectiveState, 'completed' | 'failed' | 'blocked' | 'cancelled'>;
  authority_fingerprint_sha256?: string;
}

export interface CommandReceiptRecordV1 {
  readonly version: 1;
  readonly command: { readonly name: string; readonly args: unknown };
  readonly envelope: InvocationEnvelopeV1;
  readonly declaration: ManagedCommandDeclaration;
  readonly sanitization: {
    readonly version: 1;
    readonly credential_keys: readonly string[];
  };
  readonly receipt: CommandReceipt;
}

export interface CommittedCommandReceiptV1 extends CommandReceiptRecordV1 {
  readonly command_receipt_event_id: string;
  readonly journal_seq: number;
}

export interface ObservationReceiptRecordV1 {
  readonly version: 1;
  readonly objective_id: string;
  readonly run_id: string;
  readonly turn_id: string;
  readonly call_id: string;
  readonly command_name: string;
  readonly command_receipt_event_id: string;
  readonly serialized: string;
  readonly serialized_bytes: number;
  readonly source_bytes: number;
  readonly source_sha256: string;
  readonly truncated: boolean;
}

export interface ProjectedObservationV1 extends ObservationReceiptRecordV1 {
  readonly observation_event_id: string;
  readonly journal_seq: number;
}

export interface ContextProjectionV1 {
  readonly version: 1;
  readonly run_id: string;
  readonly observations: readonly ProjectedObservationV1[];
}

export interface CommandReceiptCommittedEvent {
  readonly type: 'command.receipt_committed';
  readonly receipt: CommandReceiptRecordV1;
}

export interface ObservationReceiptCommittedEvent {
  readonly type: 'observation.receipt_committed';
  readonly receipt: ObservationReceiptRecordV1;
}

export type CompletionEvidenceKindV1 =
  | 'delivery_receipt'
  | 'task_terminal'
  | 'verification_receipt';

export type ProgressEvidenceKindV1 =
  | 'objective_transition'
  | 'step_transition'
  | 'external_version'
  | 'artifact_ref'
  | 'verification_receipt'
  | 'required_delivery_receipt';

export interface EvidenceSourceProvenanceV1 {
  readonly event_id: string;
  readonly journal_seq: number;
  readonly event_family: string;
  readonly receipt_id: string;
}

export type CompletionAttestedStateV1 =
  | { readonly kind: 'delivered'; readonly state: string; readonly delivery_binding_ref: string }
  | { readonly kind: 'task_terminal'; readonly state: string }
  | { readonly kind: 'verified'; readonly state: string; readonly verdict: 'passed' };

export interface AttestedEvidenceV1 {
  readonly version: 1;
  readonly evidence_id: string;
  readonly objective_id: string;
  readonly run_id: string;
  readonly call_id: string;
  readonly requirement_id: string;
  readonly kind: CompletionEvidenceKindV1;
  readonly subject: ObjectiveSubjectV1;
  readonly source_revision: number;
  readonly verifier_id: string;
  readonly fingerprint_domain: string;
  readonly fingerprint_version: number;
  readonly fingerprint_sha256: string;
  readonly proof_key: string;
  readonly attested_state: CompletionAttestedStateV1;
  readonly source: EvidenceSourceProvenanceV1;
  readonly authority_fingerprint_sha256: string;
  readonly journal_seq: number;
}

interface ProgressEvidenceCommonV1 {
  readonly version: 1;
  readonly progress_id: string;
  readonly objective_id: string;
  readonly run_id: string;
  readonly verifier_id: string;
  readonly fingerprint_domain: string;
  readonly fingerprint_version: number;
  readonly fingerprint_sha256: string;
  readonly proof_key: string;
  readonly source: EvidenceSourceProvenanceV1;
  readonly authority_fingerprint_sha256: string;
  readonly journal_seq: number;
}

export type ProgressEvidenceV1 = ProgressEvidenceCommonV1 & (
  | { readonly kind: 'objective_transition'; readonly from_state: string; readonly to_state: string; readonly transition_revision: number }
  | { readonly kind: 'step_transition'; readonly step_id: string; readonly from_state: string; readonly to_state: string; readonly step_revision: number }
  | { readonly kind: 'external_version'; readonly external_domain: string; readonly external_subject: string; readonly source_revision: number }
  | { readonly kind: 'artifact_ref'; readonly artifact_ref: string; readonly content_sha256: string }
  | { readonly kind: 'verification_receipt'; readonly receipt_id: string }
  | { readonly kind: 'required_delivery_receipt'; readonly receipt_id: string }
);

export interface TurnProgressRecordV1 {
  readonly version: 1;
  readonly objective_id: string;
  readonly run_id: string;
  readonly turn_id: string;
  readonly evidence_ids: readonly string[];
  readonly novel_evidence_keys: readonly string[];
  readonly novel_evidence_count: number;
  readonly no_progress_streak: number;
  readonly stop_reason: 'no_progress' | null;
  readonly authority_fingerprint_sha256: string;
  readonly journal_seq: number;
}

export interface TurnFinishedRecordV1 {
  readonly version: 1;
  readonly objective_id: string;
  readonly run_id: string;
  readonly turn_id: string;
  readonly outcome: 'finished';
  readonly authority_fingerprint_sha256: string;
  readonly journal_seq: number;
}

export interface CompletionBlockerProjectionEventV1 {
  readonly version: 1;
  readonly objective_id: string;
  readonly pending_ids: readonly string[];
  readonly uncertain_ids: readonly string[];
  readonly approval_required_ids: readonly string[];
  readonly base_journal_seq: number;
  readonly base_journal_hash: string;
  readonly authority_fingerprint_sha256: string;
  readonly journal_seq: number;
}

export interface CommittedCompletionBlockerProjectionV1
  extends CompletionBlockerProjectionEventV1 {
  readonly journal_hash: string;
}

export interface CompletionEvidenceAttestedEvent {
  readonly type: 'completion.evidence_attested';
  readonly evidence: AttestedEvidenceV1;
}

export interface ProgressEvidenceAttestedEvent {
  readonly type: 'progress.evidence_attested';
  readonly evidence: ProgressEvidenceV1;
}

export interface TurnProgressFinishedEvent {
  readonly type: 'turn.progress_finished';
  readonly progress: TurnProgressRecordV1;
}
export interface TurnFinishedEvent {
  readonly type: 'turn.finished';
  readonly turn: TurnFinishedRecordV1;
}
export interface CompletionBlockersProjectedEvent {
  readonly type: 'completion.blockers_projected';
  readonly blockers: CompletionBlockerProjectionEventV1;
}

export interface KernelTurnRecordV1 {
  readonly version: 1;
  readonly objective_id: string;
  readonly run_id: string;
  readonly turn_id: string;
  readonly turn_index: number;
  readonly state: 'started' | 'outcome_committed';
  readonly outcome?: ProposedTurn;
  readonly authority_fingerprint_sha256: string;
  readonly journal_seq: number;
}

export interface KernelTurnContextRecordV1 extends GenerationContextCommitV1 {
  readonly objective_id: string;
  readonly authority_fingerprint_sha256: string;
  readonly journal_seq: number;
}

export interface KernelCallRecordV1 {
  readonly version: 1;
  readonly objective_id: string;
  readonly run_id: string;
  readonly turn_id: string;
  readonly call_id: string;
  readonly ordinal: number;
  readonly call: ProposedCall;
  readonly declaration: ManagedCommandDeclaration;
  readonly envelope: InvocationEnvelopeV1;
  readonly state: 'prepared' | 'authorized' | 'approval_required' | 'dispatched' | 'uncertain' | 'skipped';
  readonly attempt: number;
  readonly authorization_epoch: number;
  readonly grant_proof?: {
    readonly call_id: string;
    readonly policy_epoch: string;
    readonly deadline_at: string;
    readonly token_sha256: string;
  };
  readonly approval_id?: string;
  readonly reason?: string;
  readonly authority_fingerprint_sha256: string;
  readonly journal_seq: number;
}

export interface KernelApprovalRecordV1 {
  readonly version: 1;
  readonly objective_id: string;
  readonly run_id: string;
  readonly call_id: string;
  readonly approval_id: string;
  readonly state: 'requested' | 'approved' | 'denied';
  readonly reason?: string;
  readonly resolution_request_id?: string;
  readonly authority_fingerprint_sha256: string;
  readonly journal_seq: number;
}

export interface KernelControlRecordV1 {
  readonly version: 1;
  readonly objective_id: string;
  readonly run_id: string;
  readonly request_id: string;
  readonly action: 'pause' | 'resume' | 'cancel' | 'revoke' | 'deadline' | 'reconcile';
  readonly reason?: string;
  readonly authorization_epoch: number;
  readonly authority_fingerprint_sha256: string;
  readonly journal_seq: number;
}

export interface KernelDeliveryRecordV1 {
  readonly version: 1;
  readonly objective_id: string;
  readonly run_id: string;
  readonly turn_id: string;
  readonly delivery_id: string;
  readonly binding_ref: string;
  readonly request_sha256: string;
  readonly envelope: InvocationEnvelopeV1;
  readonly state: 'prepared' | 'authorized' | 'dispatched' | 'uncertain' | 'receipt_committed';
  readonly authorization_epoch: number;
  readonly declaration?: ManagedCommandDeclaration;
  readonly grant_proof?: KernelCallRecordV1['grant_proof'];
  readonly receipt?: DeliveryReceiptV1;
  readonly reason?: string;
  readonly authority_fingerprint_sha256: string;
  readonly journal_seq: number;
}

export interface KernelTurnStartedEvent { readonly type: 'turn.started'; readonly turn: KernelTurnRecordV1 }
export interface KernelTurnContextCommittedEvent { readonly type: 'turn.context_committed'; readonly context: KernelTurnContextRecordV1 }
export interface KernelTurnOutcomeCommittedEvent { readonly type: 'turn.outcome_committed'; readonly turn: KernelTurnRecordV1 }
export interface KernelCommandEvent {
  readonly type:
    | 'command.prepared' | 'command.authorized' | 'command.dispatched'
    | 'command.uncertain' | 'command.skipped'
    | 'command.recovery_dispatched' | 'command.reconcile_started'
    | 'command.recovery_uncertain';
  readonly call: KernelCallRecordV1;
}
export interface KernelApprovalEvent {
  readonly type: 'approval.requested' | 'approval.resolved';
  readonly approval: KernelApprovalRecordV1;
}
export interface KernelControlEvent { readonly type: 'kernel.control_committed'; readonly control: KernelControlRecordV1 }
export interface KernelDeliveryEvent {
  readonly type: 'delivery.prepared' | 'delivery.authorized' | 'delivery.dispatched' | 'delivery.reconcile_started'
    | 'delivery.uncertain' | 'delivery.receipt_committed';
  readonly delivery: KernelDeliveryRecordV1;
}

export type ExecutionEventV1 =
  | ObjectiveAdmittedEvent
  | TriggerAcceptedEvent
  | RunStartedEvent
  | RunTerminalEvent
  | ObjectiveTerminalEvent
  | CommandReceiptCommittedEvent
  | ObservationReceiptCommittedEvent
  | CompletionEvidenceAttestedEvent
  | ProgressEvidenceAttestedEvent
  | TurnProgressFinishedEvent
  | TurnFinishedEvent
  | CompletionBlockersProjectedEvent
  | KernelTurnStartedEvent
  | KernelTurnContextCommittedEvent
  | KernelTurnOutcomeCommittedEvent
  | KernelCommandEvent
  | KernelApprovalEvent
  | KernelControlEvent
  | KernelDeliveryEvent;

export interface ExecutionEventEnvelopeV1 {
  format_version: typeof EXECUTION_FORMAT_VERSION;
  journal_id: string;
  seq: number;
  event_id: string;
  aggregate_id: string;
  causation_id: string;
  payload: ExecutionEventV1;
  previous_hash: string | null;
  hash: string;
}

export type UnhashedExecutionEventEnvelopeV1 = Omit<ExecutionEventEnvelopeV1, 'hash'>;

export interface ExecutionState {
  journal_id: string | null;
  seq: number;
  hash: string | null;
  event_ids: Readonly<Record<string, true>>;
  event_seq_by_id: Readonly<Record<string, number>>;
  event_type_by_id: Readonly<Record<string, string>>;
  objectives: Readonly<Record<string, ObjectiveRecord>>;
  triggers: Readonly<Record<string, TriggerRecord>>;
  runs: Readonly<Record<string, RunRecord>>;
  objective_ids_by_canonical_key: Readonly<Record<string, string>>;
  trigger_ids_by_delivery_dedupe_key: Readonly<Record<string, string>>;
  admission_fingerprints_by_delivery_dedupe_key: Readonly<Record<string, string>>;
  command_receipts_by_call_id: Readonly<Record<string, CommittedCommandReceiptV1>>;
  observation_receipts_by_call_id: Readonly<Record<string, ProjectedObservationV1>>;
  context_projections_by_run_id: Readonly<Record<string, ContextProjectionV1>>;
  completion_evidence_by_id: Readonly<Record<string, AttestedEvidenceV1>>;
  completion_evidence_id_by_proof_key: Readonly<Record<string, string>>;
  progress_evidence_by_id: Readonly<Record<string, ProgressEvidenceV1>>;
  turn_progress_by_turn_id: Readonly<Record<string, TurnProgressRecordV1>>;
  progress_novelty_keys_by_objective_id: Readonly<Record<string, readonly string[]>>;
  no_progress_streak_by_run_id: Readonly<Record<string, number>>;
  no_progress_threshold_seq_by_run_id: Readonly<Record<string, number>>;
  finished_turns_by_turn_id: Readonly<Record<string, TurnFinishedRecordV1>>;
  completion_blockers_by_objective_id:
    Readonly<Record<string, CommittedCompletionBlockerProjectionV1>>;
  kernel_turns_by_turn_id: Readonly<Record<string, KernelTurnRecordV1>>;
  kernel_context_by_turn_id: Readonly<Record<string, KernelTurnContextRecordV1>>;
  kernel_calls_by_call_id: Readonly<Record<string, KernelCallRecordV1>>;
  kernel_approvals_by_id: Readonly<Record<string, KernelApprovalRecordV1>>;
  kernel_controls_by_request_id: Readonly<Record<string, KernelControlRecordV1>>;
  kernel_deliveries_by_run_id: Readonly<Record<string, KernelDeliveryRecordV1>>;
}

export function createExecutionState(): ExecutionState {
  return immutableClone({
    journal_id: null,
    seq: 0,
    hash: null,
    event_ids: {},
    event_seq_by_id: {},
    event_type_by_id: {},
    objectives: {},
    triggers: {},
    runs: {},
    objective_ids_by_canonical_key: {},
    trigger_ids_by_delivery_dedupe_key: {},
    admission_fingerprints_by_delivery_dedupe_key: {},
    command_receipts_by_call_id: {},
    observation_receipts_by_call_id: {},
    context_projections_by_run_id: {},
    completion_evidence_by_id: {},
    completion_evidence_id_by_proof_key: {},
    progress_evidence_by_id: {},
    turn_progress_by_turn_id: {},
    progress_novelty_keys_by_objective_id: {},
    no_progress_streak_by_run_id: {},
    no_progress_threshold_seq_by_run_id: {},
    finished_turns_by_turn_id: {},
    completion_blockers_by_objective_id: {},
    kernel_turns_by_turn_id: {},
    kernel_context_by_turn_id: {},
    kernel_calls_by_call_id: {},
    kernel_approvals_by_id: {},
    kernel_controls_by_request_id: {},
    kernel_deliveries_by_run_id: {},
  });
}

export function immutableClone<T>(value: T): T {
  const clone = structuredClone(value);
  const seen = new WeakSet<object>();
  const freeze = (current: unknown): void => {
    if (typeof current !== 'object' || current === null || seen.has(current)) return;
    seen.add(current);
    for (const nested of Object.values(current)) freeze(nested);
    Object.freeze(current);
  };
  freeze(clone);
  return clone;
}

export function canonicalObjectiveKey(subject: ObjectiveSubjectV1): string {
  return JSON.stringify([
    subject.authority,
    subject.organization_id ?? null,
    subject.object_type,
    subject.object_id,
  ]);
}

function assertNonEmpty(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be non-empty`);
  }
}

function assertRevision(value: unknown, field: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${field} must be a nonnegative safe integer`);
  }
}

function assertZero(value: unknown, field: string): asserts value is 0 {
  assertRevision(value, field);
  if (value !== 0) throw new Error(`${field} must be 0 when a Run starts`);
}

function canonicalIsoMillis(value: unknown, field: string): number {
  assertNonEmpty(value, field);
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== value) {
    throw new Error(`${field} must be a canonical ISO timestamp with milliseconds`);
  }
  return timestamp;
}

function normalizeSubject(subject: ObjectiveSubjectV1, field: string): ObjectiveSubjectV1 {
  if (typeof subject !== 'object' || subject === null) {
    throw new Error(`${field} must be an object`);
  }
  assertExactKeys(
    subject as unknown as Record<string, unknown>,
    ['authority', 'organization_id', 'object_type', 'object_id'],
    field,
  );
  assertNonEmpty(subject.authority, `${field}.authority`);
  assertNonEmpty(subject.object_type, `${field}.object_type`);
  assertNonEmpty(subject.object_id, `${field}.object_id`);
  if (subject.organization_id !== undefined) {
    assertNonEmpty(subject.organization_id, `${field}.organization_id`);
  }
  return {
    authority: subject.authority,
    ...(subject.organization_id === undefined ? {} : { organization_id: subject.organization_id }),
    object_type: subject.object_type,
    object_id: subject.object_id,
  };
}

function normalizeRequirement(
  requirement: CompletionRequirementV1,
  index: number,
): CompletionRequirementV1 {
  const field = `completion_contract.requirements[${index}]`;
  if (typeof requirement !== 'object' || requirement === null) {
    throw new Error(`${field} must be an object`);
  }
  assertExactKeys(
    requirement as unknown as Record<string, unknown>,
    [
      'requirement_id',
      'kind',
      'subject',
      'minimum_source_revision',
      'trusted_issuers',
      'expected_state',
    ],
    field,
  );
  assertNonEmpty(requirement.requirement_id, `${field}.requirement_id`);
  if (!['delivery_receipt', 'task_terminal', 'verification_receipt'].includes(requirement.kind)) {
    throw new Error(`${field}.kind is unsupported`);
  }
  assertRevision(requirement.minimum_source_revision, `${field}.minimum_source_revision`);
  if (!Array.isArray(requirement.trusted_issuers) || requirement.trusted_issuers.length === 0) {
    throw new Error(`${field}.trusted_issuers must be non-empty`);
  }
  assertExactJsonArray(requirement.trusted_issuers, `${field}.trusted_issuers`);
  const trusted_issuers = requirement.trusted_issuers.map((issuer, issuerIndex) => {
    assertNonEmpty(issuer, `${field}.trusted_issuers[${issuerIndex}]`);
    return issuer;
  });
  if (requirement.expected_state !== undefined) {
    assertNonEmpty(requirement.expected_state, `${field}.expected_state`);
  }
  return {
    requirement_id: requirement.requirement_id,
    kind: requirement.kind,
    subject: normalizeSubject(requirement.subject, `${field}.subject`),
    minimum_source_revision: requirement.minimum_source_revision,
    trusted_issuers,
    ...(requirement.expected_state === undefined
      ? {}
      : { expected_state: requirement.expected_state }),
  };
}

export function normalizeAdmission(admission: ObjectiveAdmissionV1): ObjectiveAdmissionV1 {
  if (typeof admission !== 'object' || admission === null) {
    throw new Error('admission must be an object');
  }
  assertExactKeys(
    admission as unknown as Record<string, unknown>,
    [
      'version',
      'delivery_dedupe_key',
      'canonical_subject',
      'source_revision',
      'completion_contract',
      'delivery_binding_ref',
      'termination_intent',
    ],
    'admission',
  );
  if (admission.version !== 1) throw new Error('admission.version must be 1');
  if (admission.termination_intent !== undefined && admission.termination_intent !== 'cancel') {
    throw new Error('admission.termination_intent is unsupported');
  }
  assertNonEmpty(admission.delivery_dedupe_key, 'delivery_dedupe_key');
  assertRevision(admission.source_revision, 'source_revision');
  if (typeof admission.completion_contract !== 'object'
      || admission.completion_contract === null) {
    throw new Error('completion_contract must be an object');
  }
  const contract = admission.completion_contract;
  assertExactKeys(
    contract as unknown as Record<string, unknown>,
    ['version', 'mode', 'requirements', 'delivery_binding_ref'],
    'completion_contract',
  );
  if (contract.version !== 1) throw new Error('completion_contract.version must be 1');
  if (contract.mode !== 'reply' && contract.mode !== 'task') {
    throw new Error('completion_contract.mode is unsupported');
  }
  if (!Array.isArray(contract.requirements)) {
    throw new Error('completion_contract.requirements must be an array');
  }
  const delivery = admission.delivery_binding_ref ?? contract.delivery_binding_ref;
  if (admission.delivery_binding_ref !== undefined) {
    assertNonEmpty(admission.delivery_binding_ref, 'delivery_binding_ref');
  }
  if (contract.delivery_binding_ref !== undefined) {
    assertNonEmpty(contract.delivery_binding_ref, 'completion_contract.delivery_binding_ref');
  }
  if (admission.delivery_binding_ref !== undefined
      && contract.delivery_binding_ref !== undefined
      && admission.delivery_binding_ref !== contract.delivery_binding_ref) {
    throw new Error('admission delivery bindings conflict');
  }
  const canonicalSubject = normalizeSubject(admission.canonical_subject, 'canonical_subject');
  const requirements = contract.requirements.map(normalizeRequirement);
  const seen = new Set<string>();
  for (const current of requirements) {
    if (seen.has(current.requirement_id)) {
      throw new Error(`duplicate requirement ID ${current.requirement_id}`);
    }
    seen.add(current.requirement_id);
    if (!sameValue(current.subject, canonicalSubject)) {
      throw new Error('completion requirement subject must equal canonical_subject');
    }
  }
  return {
    version: 1,
    delivery_dedupe_key: admission.delivery_dedupe_key,
    canonical_subject: canonicalSubject,
    source_revision: admission.source_revision,
    completion_contract: {
      version: 1,
      mode: contract.mode,
      requirements,
      ...(delivery === undefined ? {} : { delivery_binding_ref: delivery }),
    },
    ...(delivery === undefined ? {} : { delivery_binding_ref: delivery }),
    ...(admission.termination_intent === undefined ? {} : { termination_intent: admission.termination_intent }),
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record).sort().map((key) => [key, canonicalize(record[key])]),
  );
}

export function admissionFingerprint(admission: ObjectiveAdmissionV1): string {
  return JSON.stringify(canonicalize(admission));
}

export function unionCompletionContracts(
  current: CompletionContractV1,
  incoming: CompletionContractV1,
): CompletionContractV1 {
  if (current.mode !== incoming.mode) {
    throw new Error('completion mode conflicts with the existing Objective');
  }
  if (current.delivery_binding_ref !== undefined
      && incoming.delivery_binding_ref !== undefined
      && current.delivery_binding_ref !== incoming.delivery_binding_ref) {
    throw new Error('delivery binding conflicts with the existing Objective');
  }
  const deliveryBinding = current.delivery_binding_ref ?? incoming.delivery_binding_ref;
  const requirements = [...current.requirements];
  const byId = new Map(requirements.map((requirement) => [requirement.requirement_id, requirement]));
  for (const requirement of incoming.requirements) {
    const existing = byId.get(requirement.requirement_id);
    if (existing === undefined) {
      requirements.push(requirement);
      byId.set(requirement.requirement_id, requirement);
    } else if (existing.kind === 'task_terminal' && requirement.kind === 'task_terminal'
        && JSON.stringify(canonicalize({ ...existing, minimum_source_revision: 0 }))
          === JSON.stringify(canonicalize({ ...requirement, minimum_source_revision: 0 }))) {
      const revised = {
        ...existing,
        minimum_source_revision: Math.max(existing.minimum_source_revision, requirement.minimum_source_revision),
      };
      const index = requirements.findIndex((item) => item.requirement_id === requirement.requirement_id);
      requirements[index] = revised;
      byId.set(requirement.requirement_id, revised);
    } else if (JSON.stringify(canonicalize(existing)) !== JSON.stringify(canonicalize(requirement))) {
      throw new Error(`requirement ${requirement.requirement_id} conflicts with the existing contract`);
    }
  }
  return {
    version: 1,
    mode: current.mode,
    requirements,
    ...(deliveryBinding === undefined ? {} : { delivery_binding_ref: deliveryBinding }),
  };
}

export function assertCompatibleDeliveryBinding(
  current: CompletionContractV1,
  incoming: CompletionContractV1,
): void {
  if (current.delivery_binding_ref !== undefined
      && incoming.delivery_binding_ref !== undefined
      && current.delivery_binding_ref !== incoming.delivery_binding_ref) {
    throw new Error('delivery binding conflicts with the existing Objective');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertExactKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw new Error(`${field} has unknown key ${key}`);
  }
}

function parseFormatVersion(value: unknown): { major: number; minor: number } {
  if (typeof value === 'number') return { major: value, minor: 0 };
  if (typeof value === 'string') {
    const match = /^(\d+)\.(\d+)$/.exec(value);
    if (match !== null) return { major: Number(match[1]), minor: Number(match[2]) };
  }
  if (isRecord(value)) {
    assertExactKeys(value, ['major', 'minor'], 'format_version');
    if (typeof value.major === 'number' && typeof value.minor === 'number') {
      return { major: value.major, minor: value.minor };
    }
  }
  return { major: Number.NaN, minor: Number.NaN };
}

function upcastMinorZeroPayload(payload: unknown): unknown {
  if (!isRecord(payload) || typeof payload.type !== 'string') {
    throw new Error('format 1.0 event payload must have a string type');
  }
  switch (payload.type) {
    case 'objective.admitted':
    case 'trigger.accepted':
    case 'run.started':
    case 'objective.terminal':
      return payload;
    case 'run.terminal':
      throw new Error(
        'run.terminal format 1.0 cannot be upcast without objective_disposition',
      );
    default:
      throw new Error(`unsupported execution event type ${payload.type} for format 1.0`);
  }
}

/** 4e40afb encoded cancellation only in the normalized admission, not the Trigger record. */
function upcastCancellationTriggerPayload(payload: unknown, minor: number): unknown {
  if (minor !== 7 || !isRecord(payload)
      || (payload.type !== 'objective.admitted' && payload.type !== 'trigger.accepted')) {
    return payload;
  }
  const admission = payload.admission;
  const trigger = payload.trigger;
  if (!isRecord(admission) || admission.termination_intent !== 'cancel' || !isRecord(trigger)
      || Object.hasOwn(trigger, 'termination_intent')) {
    return payload;
  }
  return { ...payload, trigger: { ...trigger, termination_intent: 'cancel' } };
}

export interface UpcastedExecutionEventEnvelope {
  readonly format_version: typeof EXECUTION_FORMAT_VERSION;
  readonly journal_id: unknown;
  readonly seq: unknown;
  readonly event_id: unknown;
  readonly aggregate_id: unknown;
  readonly causation_id: unknown;
  readonly payload: unknown;
  readonly previous_hash: unknown;
  readonly hash: unknown;
}

/**
 * Task 4 must verify the raw serialized record and hash chain before calling this pure upcaster.
 * This boundary validates version/envelope shape and legacy event-family compatibility only;
 * payload contents remain unknown until reduction. V1.0 run.terminal is intentionally rejected
 * because its missing objective disposition cannot be inferred safely.
 */
export function upcastExecutionEventEnvelopeAfterHashVerification(
  input: unknown,
): UpcastedExecutionEventEnvelope {
  if (!isRecord(input)) throw new Error('execution event envelope must be an object');
  assertExactKeys(
    input,
    [
      'format_version',
      'journal_id',
      'seq',
      'event_id',
      'aggregate_id',
      'causation_id',
      'payload',
      'previous_hash',
      'hash',
    ],
    'execution event envelope',
  );
  const version = parseFormatVersion(input.format_version);
  if (!Number.isSafeInteger(version.major)
      || !Number.isSafeInteger(version.minor)
      || version.major !== EXECUTION_FORMAT_VERSION.major
      || version.minor < 0
      || version.minor > EXECUTION_FORMAT_VERSION.minor) {
    throw new Error('unsupported execution event format');
  }
  let payload = version.minor === 0
    ? upcastMinorZeroPayload(input.payload)
    : input.payload;
  payload = upcastCancellationTriggerPayload(payload, version.minor);
  if (version.minor < 4 && isRecord(payload)
      && [
        'completion.evidence_attested', 'progress.evidence_attested',
        'turn.progress_finished', 'turn.finished', 'completion.blockers_projected',
      ]
        .includes(payload.type as string)) {
    throw new Error(`format 1.${version.minor} cannot contain Task 7 event family ${String(payload.type)}`);
  }
  if (version.minor === 2 && isRecord(payload)
      && (payload.type === 'command.receipt_committed'
        || payload.type === 'observation.receipt_committed')) {
    throw new Error('format 1.2 command observations lack replay-verifiable sanitization');
  }
  return immutableClone({
    format_version: EXECUTION_FORMAT_VERSION,
    journal_id: input.journal_id,
    seq: input.seq,
    event_id: input.event_id,
    aggregate_id: input.aggregate_id,
    causation_id: input.causation_id,
    payload,
    previous_hash: input.previous_hash,
    hash: input.hash,
  });
}

function validateEnvelope(state: ExecutionState, input: unknown): ExecutionEventEnvelopeV1 {
  const upcasted = upcastExecutionEventEnvelopeAfterHashVerification(input);
  const event = upcasted as unknown as ExecutionEventEnvelopeV1;
  assertNonEmpty(event.journal_id, 'journal_id');
  assertNonEmpty(event.event_id, 'event_id');
  assertNonEmpty(event.aggregate_id, 'aggregate_id');
  assertNonEmpty(event.causation_id, 'causation_id');
  assertNonEmpty(event.hash, 'hash');
  if (!Number.isSafeInteger(event.seq) || event.seq <= 0) {
    throw new Error('seq must be a positive safe integer');
  }
  if (event.seq !== state.seq + 1) {
    throw new Error(`event seq ${event.seq} does not follow cursor ${state.seq}`);
  }
  if (ownRecordValue(state.event_ids, event.event_id) !== undefined) {
    throw new Error(`event_id ${event.event_id} already exists`);
  }
  if (state.journal_id !== null && event.journal_id !== state.journal_id) {
    throw new Error('event journal_id does not match replay state');
  }
  if (event.previous_hash !== state.hash) {
    throw new Error('event previous_hash does not match replay state');
  }
  if (!isRecord(event.payload) || typeof event.payload.type !== 'string') {
    throw new Error('event payload must have a string type');
  }
  return event;
}

function assertRecord(value: unknown, field: string): asserts value is Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${field} must be an object`);
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalize(left)) === JSON.stringify(canonicalize(right));
}

function ownRecordValue<T>(
  records: Readonly<Record<string, T>>,
  key: string,
): T | undefined {
  return Object.prototype.hasOwnProperty.call(records, key) ? records[key] : undefined;
}

function assertNewId(records: Readonly<Record<string, unknown>>, id: string, field: string): void {
  assertNonEmpty(id, field);
  if (ownRecordValue(records, id) !== undefined) {
    throw new Error(`${field} ${id} already exists`);
  }
}

function applyCursor(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): Pick<ExecutionState, 'journal_id' | 'seq' | 'hash' | 'event_ids' | 'event_seq_by_id' | 'event_type_by_id'> {
  return {
    journal_id: event.journal_id,
    seq: event.seq,
    hash: event.hash,
    event_ids: { ...state.event_ids, [event.event_id]: true },
    event_seq_by_id: { ...state.event_seq_by_id, [event.event_id]: event.seq },
    event_type_by_id: {
      ...state.event_type_by_id,
      [event.event_id]: (event.payload as { type: string }).type,
    },
  };
}

const TERMINAL_OBJECTIVE_STATES: readonly ObjectiveState[] = [
  'completed', 'failed', 'blocked', 'cancelled',
];
const TERMINAL_RUN_STATES: readonly RunState[] = [
  'completed', 'failed', 'blocked', 'cancelled',
];
const STOP_REASONS: readonly StopReason[] = [
  'completed',
  'yielded',
  'max_turns',
  'max_commands',
  'deadline_exceeded',
  'no_progress',
  'approval_required',
  'command_uncertain',
  'delivery_failed',
  'provider_failed',
  'permission_denied',
  'authorization_revoked',
  'recovery_failed',
  'internal_error',
  'cancelled',
];
const RUN_TERMINAL_MATRIX: Readonly<Record<
  Extract<RunState, 'completed' | 'failed' | 'blocked' | 'cancelled'>,
  readonly StopReason[]
>> = {
  completed: ['completed'],
  failed: [
    'max_turns',
    'max_commands',
    'deadline_exceeded',
    'no_progress',
    'delivery_failed',
    'provider_failed',
    'recovery_failed',
    'internal_error',
  ],
  blocked: [
    'permission_denied',
    'authorization_revoked',
  ],
  cancelled: ['cancelled'],
};

function reduceObjectiveAdmitted(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as ObjectiveAdmittedEvent;
  assertExactKeys(
    payload as unknown as Record<string, unknown>,
    ['type', 'objective', 'trigger', 'admission'],
    'objective.admitted payload',
  );
  assertRecord(payload.objective, 'objective');
  assertRecord(payload.trigger, 'trigger');
  assertExactKeys(
    payload.objective as unknown as Record<string, unknown>,
    [
      'objective_id',
      'canonical_key',
      'subject',
      'admitted_source_revision',
      'completion',
      'state',
      'active_run_id',
      'terminal_run_id',
    ],
    'Objective record',
  );
  assertExactKeys(
    payload.trigger as unknown as Record<string, unknown>,
    [
      'trigger_id',
      'delivery_dedupe_key',
      'objective_id',
      'source_revision',
      'status',
      'delivery_binding_ref',
      'termination_intent',
    ],
    'Trigger record',
  );
  const admission = normalizeAdmission(payload.admission);
  const objective = payload.objective;
  const trigger = payload.trigger;
  assertNewId(state.objectives, objective.objective_id, 'objective_id');
  assertNewId(state.triggers, trigger.trigger_id, 'trigger_id');
  const canonicalKey = canonicalObjectiveKey(admission.canonical_subject);
  if (ownRecordValue(state.objective_ids_by_canonical_key, canonicalKey) !== undefined) {
    throw new Error('objective.admitted duplicates a canonical Objective');
  }
  if (ownRecordValue(
    state.trigger_ids_by_delivery_dedupe_key,
    admission.delivery_dedupe_key,
  ) !== undefined) {
    throw new Error('objective.admitted duplicates a delivery dedupe key');
  }
  if (objective.canonical_key !== canonicalKey
      || !sameValue(objective.subject, admission.canonical_subject)
      || objective.admitted_source_revision !== admission.source_revision
      || !sameValue(objective.completion, admission.completion_contract)
      || objective.state !== 'accepted'
      || objective.active_run_id !== undefined) {
    throw new Error('objective.admitted Objective does not match its admission');
  }
  if (objective.terminal_run_id !== undefined) {
    throw new Error('objective.admitted Objective cannot have terminal_run_id');
  }
  if (trigger.objective_id !== objective.objective_id
      || trigger.delivery_dedupe_key !== admission.delivery_dedupe_key
      || trigger.source_revision !== admission.source_revision
      || trigger.status !== 'accepted'
      || trigger.delivery_binding_ref !== admission.delivery_binding_ref
      || trigger.termination_intent !== admission.termination_intent) {
    throw new Error('objective.admitted Trigger does not match its admission');
  }
  if (event.aggregate_id !== objective.objective_id || event.causation_id !== trigger.trigger_id) {
    throw new Error('objective.admitted envelope IDs do not match its records');
  }
  return {
    ...state,
    ...applyCursor(state, event),
    objectives: { ...state.objectives, [objective.objective_id]: objective },
    triggers: { ...state.triggers, [trigger.trigger_id]: trigger },
    objective_ids_by_canonical_key: {
      ...state.objective_ids_by_canonical_key,
      [objective.canonical_key]: objective.objective_id,
    },
    trigger_ids_by_delivery_dedupe_key: {
      ...state.trigger_ids_by_delivery_dedupe_key,
      [trigger.delivery_dedupe_key]: trigger.trigger_id,
    },
    admission_fingerprints_by_delivery_dedupe_key: {
      ...state.admission_fingerprints_by_delivery_dedupe_key,
      [trigger.delivery_dedupe_key]: admissionFingerprint(admission),
    },
  };
}

function reduceTriggerAccepted(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as TriggerAcceptedEvent;
  assertExactKeys(
    payload as unknown as Record<string, unknown>,
    ['type', 'trigger', 'admission', 'completion'],
    'trigger.accepted payload',
  );
  assertRecord(payload.trigger, 'trigger');
  assertExactKeys(
    payload.trigger as unknown as Record<string, unknown>,
    [
      'trigger_id',
      'delivery_dedupe_key',
      'objective_id',
      'source_revision',
      'status',
      'delivery_binding_ref',
      'termination_intent',
    ],
    'Trigger record',
  );
  const admission = normalizeAdmission(payload.admission);
  const trigger = payload.trigger;
  assertNewId(state.triggers, trigger.trigger_id, 'trigger_id');
  const objective = ownRecordValue(state.objectives, trigger.objective_id);
  if (objective === undefined) throw new Error('trigger.accepted references an unknown Objective');
  if (TERMINAL_OBJECTIVE_STATES.includes(objective.state)) {
    throw new Error('terminal Objective cannot accept another Trigger');
  }
  if (objective.terminal_run_id !== undefined) {
    throw new Error('Objective is sealed for terminal publication');
  }
  if (canonicalObjectiveKey(admission.canonical_subject) !== objective.canonical_key) {
    throw new Error('trigger.accepted admission has a different canonical Objective');
  }
  if (ownRecordValue(
    state.trigger_ids_by_delivery_dedupe_key,
    admission.delivery_dedupe_key,
  ) !== undefined) {
    throw new Error('trigger.accepted duplicates a delivery dedupe key');
  }
  const expectedStatus = admission.source_revision > objective.admitted_source_revision
    ? 'accepted'
    : 'stale';
  const completion = expectedStatus === 'accepted'
    ? admission.termination_intent === 'cancel'
      ? objective.completion
      : unionCompletionContracts(objective.completion, admission.completion_contract)
    : objective.completion;
  if (expectedStatus === 'stale') {
    assertCompatibleDeliveryBinding(objective.completion, admission.completion_contract);
  }
  if (trigger.delivery_dedupe_key !== admission.delivery_dedupe_key
      || trigger.source_revision !== admission.source_revision
      || trigger.status !== expectedStatus
      || trigger.delivery_binding_ref !== admission.delivery_binding_ref
      || trigger.termination_intent !== admission.termination_intent
      || !sameValue(payload.completion, completion)) {
    throw new Error('trigger.accepted payload does not match its admission');
  }
  if (event.aggregate_id !== objective.objective_id || event.causation_id !== trigger.trigger_id) {
    throw new Error('trigger.accepted envelope IDs do not match its records');
  }
  const updatedObjective: ObjectiveRecord = {
    ...objective,
    admitted_source_revision: Math.max(
      objective.admitted_source_revision,
      trigger.source_revision,
    ),
    completion,
  };
  return {
    ...state,
    ...applyCursor(state, event),
    objectives: { ...state.objectives, [objective.objective_id]: updatedObjective },
    triggers: { ...state.triggers, [trigger.trigger_id]: trigger },
    trigger_ids_by_delivery_dedupe_key: {
      ...state.trigger_ids_by_delivery_dedupe_key,
      [trigger.delivery_dedupe_key]: trigger.trigger_id,
    },
    admission_fingerprints_by_delivery_dedupe_key: {
      ...state.admission_fingerprints_by_delivery_dedupe_key,
      [trigger.delivery_dedupe_key]: admissionFingerprint(admission),
    },
  };
}

function reduceRunStarted(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as RunStartedEvent;
  assertExactKeys(
    payload as unknown as Record<string, unknown>,
    ['type', 'run', 'authority_fingerprint_sha256'],
    'run.started payload',
  );
  if (payload.authority_fingerprint_sha256 !== undefined) assertSha256(payload.authority_fingerprint_sha256, 'run.started authority fingerprint');
  assertRecord(payload.run, 'run');
  const run = payload.run;
  assertExactKeys(
    run as unknown as Record<string, unknown>,
    [
      'run_id',
      'objective_id',
      'trigger_id',
      'delivery_binding_ref',
      'state',
      'authorization_epoch',
      'turn_count',
      'command_count',
      'started_at',
      'deadline_at',
      'stop_reason',
      'objective_disposition',
      'termination_intent',
      'recovery_cursor',
    ],
    'Run record',
  );
  assertNewId(state.runs, run.run_id, 'run_id');
  assertNonEmpty(run.objective_id, 'run.objective_id');
  assertNonEmpty(run.trigger_id, 'run.trigger_id');
  assertNonEmpty(run.started_at, 'run.started_at');
  assertNonEmpty(run.deadline_at, 'run.deadline_at');
  assertZero(run.authorization_epoch, 'run.authorization_epoch');
  assertZero(run.turn_count, 'run.turn_count');
  assertZero(run.command_count, 'run.command_count');
  assertZero(run.recovery_cursor, 'run.recovery_cursor');
  if (run.delivery_binding_ref !== undefined) {
    assertNonEmpty(run.delivery_binding_ref, 'run.delivery_binding_ref');
  }
  const startedAt = canonicalIsoMillis(run.started_at, 'run.started_at');
  const deadlineAt = canonicalIsoMillis(run.deadline_at, 'run.deadline_at');
  if (deadlineAt <= startedAt) throw new Error('run.deadline_at must be after run.started_at');
  if (run.state !== 'running'
      || run.stop_reason !== undefined
      || run.objective_disposition !== undefined
      || run.termination_intent !== undefined) {
    throw new Error('run.started must create a nonterminal running Run');
  }
  const objective = ownRecordValue(state.objectives, run.objective_id);
  if (objective === undefined) throw new Error('run.started references an unknown Objective');
  if (TERMINAL_OBJECTIVE_STATES.includes(objective.state)) {
    throw new Error('terminal Objective cannot start a Run');
  }
  if (objective.terminal_run_id !== undefined) {
    throw new Error('Objective is sealed for terminal publication');
  }
  if (objective.active_run_id !== undefined) {
    throw new Error('Objective already has an active Run');
  }
  const trigger = ownRecordValue(state.triggers, run.trigger_id);
  if (trigger === undefined || trigger.objective_id !== objective.objective_id) {
    throw new Error('run.started references an invalid Trigger');
  }
  if (trigger.status === 'stale') throw new Error('stale Trigger cannot start a Run');
  if (run.delivery_binding_ref !== trigger.delivery_binding_ref) {
    throw new Error('Run delivery binding must match its initiating Trigger');
  }
  if (event.aggregate_id !== objective.objective_id || event.causation_id !== trigger.trigger_id) {
    throw new Error('run.started envelope IDs do not match its records');
  }
  return {
    ...state,
    ...applyCursor(state, event),
    objectives: {
      ...state.objectives,
      [objective.objective_id]: { ...objective, state: 'running', active_run_id: run.run_id },
    },
    runs: { ...state.runs, [run.run_id]: run },
  };
}

function reduceRunTerminal(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as RunTerminalEvent;
  assertExactKeys(
    payload as unknown as Record<string, unknown>,
    ['type', 'run_id', 'state', 'stop_reason', 'objective_disposition', 'authority_fingerprint_sha256'],
    'run.terminal payload',
  );
  if (payload.authority_fingerprint_sha256 !== undefined) assertSha256(payload.authority_fingerprint_sha256, 'run.terminal authority fingerprint');
  assertNonEmpty(payload.run_id, 'run_id');
  if (!TERMINAL_RUN_STATES.includes(payload.state)) {
    throw new Error('run.terminal state must be terminal');
  }
  if (!STOP_REASONS.includes(payload.stop_reason)) {
    throw new Error('run.terminal stop_reason is unsupported');
  }
  if (!RUN_TERMINAL_MATRIX[payload.state].includes(payload.stop_reason)) {
    throw new Error('invalid Run terminal state/stop_reason combination');
  }
  if (payload.objective_disposition !== 'terminal'
      && payload.objective_disposition !== 'retryable') {
    throw new Error('run.terminal objective_disposition is unsupported');
  }
  if (payload.objective_disposition === 'retryable'
      && (payload.state === 'completed' || payload.state === 'cancelled')) {
    throw new Error('completed or cancelled Run cannot be retryable');
  }
  const run = ownRecordValue(state.runs, payload.run_id);
  if (run === undefined) throw new Error('run.terminal references an unknown Run');
  if (TERMINAL_RUN_STATES.includes(run.state)) throw new Error('terminal Run is immutable');
  const objective = ownRecordValue(state.objectives, run.objective_id);
  if (objective === undefined || objective.active_run_id !== run.run_id) {
    throw new Error('run.terminal Run is not active for its Objective');
  }
  if (event.aggregate_id !== objective.objective_id || event.causation_id !== run.run_id) {
    throw new Error('run.terminal envelope IDs do not match its Run');
  }
  const { active_run_id: _activeRunId, ...objectiveWithoutActiveRun } = objective;
  const terminalRun: RunRecord = {
    ...run,
    state: payload.state,
    stop_reason: payload.stop_reason,
    objective_disposition: payload.objective_disposition,
  };
  const updatedObjective: ObjectiveRecord = payload.objective_disposition === 'terminal'
    ? { ...objectiveWithoutActiveRun, terminal_run_id: run.run_id }
    : { ...objectiveWithoutActiveRun, state: 'accepted' };
  return {
    ...state,
    ...applyCursor(state, event),
    objectives: {
      ...state.objectives,
      [objective.objective_id]: updatedObjective,
    },
    runs: { ...state.runs, [run.run_id]: terminalRun },
  };
}

function reduceObjectiveTerminal(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as ObjectiveTerminalEvent;
  assertExactKeys(
    payload as unknown as Record<string, unknown>,
    ['type', 'objective_id', 'state', 'authority_fingerprint_sha256'],
    'objective.terminal payload',
  );
  if (payload.authority_fingerprint_sha256 !== undefined) assertSha256(payload.authority_fingerprint_sha256, 'objective.terminal authority fingerprint');
  assertNonEmpty(payload.objective_id, 'objective_id');
  if (!TERMINAL_OBJECTIVE_STATES.includes(payload.state)) {
    throw new Error('objective.terminal state must be terminal');
  }
  const objective = ownRecordValue(state.objectives, payload.objective_id);
  if (objective === undefined) throw new Error('objective.terminal references an unknown Objective');
  if (TERMINAL_OBJECTIVE_STATES.includes(objective.state)) {
    throw new Error('terminal Objective is immutable');
  }
  if (objective.active_run_id !== undefined) {
    throw new Error('Objective cannot become terminal while a Run is active');
  }
  if (event.aggregate_id !== objective.objective_id) {
    throw new Error('objective.terminal aggregate_id does not match its Objective');
  }
  if (objective.terminal_run_id === undefined
      || event.causation_id !== objective.terminal_run_id) {
    throw new Error('objective.terminal causation must identify its sealed terminal Run');
  }
  const terminalRun = ownRecordValue(state.runs, objective.terminal_run_id);
  if (terminalRun === undefined
      || terminalRun.objective_id !== objective.objective_id
      || !TERMINAL_RUN_STATES.includes(terminalRun.state)
      || terminalRun.objective_disposition !== 'terminal') {
    throw new Error('objective.terminal causation must identify its sealed terminal Run');
  }
  if (payload.state !== terminalRun.state) {
    throw new Error('Objective terminal state must agree with its terminal Run');
  }
  if (payload.state === 'completed'
      && (terminalRun.state !== 'completed' || terminalRun.stop_reason !== 'completed')) {
    throw new Error('completed Objective requires a completed/completed Run');
  }
  return {
    ...state,
    ...applyCursor(state, event),
    objectives: {
      ...state.objectives,
      [objective.objective_id]: { ...objective, state: payload.state },
    },
  };
}

function reduceKernelTurnStarted(state: ExecutionState, event: ExecutionEventEnvelopeV1): ExecutionState {
  const payload = event.payload as KernelTurnStartedEvent;
  assertStrictKeys(payload, ['type', 'turn'], [], 'turn.started payload');
  const turn = validateKernelTurn(payload.turn, 'started', event.seq);
  if (ownRecordValue(state.kernel_turns_by_turn_id, turn.turn_id) !== undefined) {
    throw new Error('turn.started turn_id already exists');
  }
  const run = ownRecordValue(state.runs, turn.run_id);
  if (run === undefined || run.objective_id !== turn.objective_id || run.state !== 'running') {
    throw new Error('turn.started requires the active running Run');
  }
  if (turn.turn_index !== run.turn_count + 1) throw new Error('turn.started index is not monotonic');
  if (event.aggregate_id !== turn.objective_id || event.causation_id !== turn.run_id) {
    throw new Error('turn.started envelope binding mismatch');
  }
  return {
    ...state, ...applyCursor(state, event),
    runs: { ...state.runs, [run.run_id]: { ...run, turn_count: turn.turn_index } },
    kernel_turns_by_turn_id: { ...state.kernel_turns_by_turn_id, [turn.turn_id]: turn },
  };
}

function reduceKernelContext(state: ExecutionState, event: ExecutionEventEnvelopeV1): ExecutionState {
  const payload = event.payload as KernelTurnContextCommittedEvent;
  assertStrictKeys(payload, ['type', 'context'], [], 'turn.context_committed payload');
  const context = payload.context;
  assertStrictKeys(context, [
    'version', 'objective_id', 'run_id', 'turn_id', 'content_sha256', 'content_bytes',
    'projection_sha256', 'storage', 'authority_fingerprint_sha256', 'journal_seq',
  ], [], 'turn context');
  if (context.version !== 1 || context.storage !== 'deferred_blob_v1') throw new Error('turn context version/storage is unsupported');
  for (const field of ['objective_id', 'run_id', 'turn_id'] as const) assertNonEmpty(context[field], `turn context.${field}`);
  assertSha256(context.content_sha256, 'turn context.content_sha256');
  assertSha256(context.projection_sha256, 'turn context.projection_sha256');
  assertRevision(context.content_bytes, 'turn context.content_bytes');
  assertSha256(context.authority_fingerprint_sha256, 'turn context authority fingerprint');
  if (context.journal_seq !== event.seq) throw new Error('turn context journal_seq mismatch');
  const turn = ownRecordValue(state.kernel_turns_by_turn_id, context.turn_id);
  if (turn === undefined || turn.state !== 'started' || turn.run_id !== context.run_id
      || turn.objective_id !== context.objective_id) throw new Error('turn context requires matching turn.started');
  if (ownRecordValue(state.kernel_context_by_turn_id, context.turn_id) !== undefined) throw new Error('turn context is immutable');
  return {
    ...state, ...applyCursor(state, event),
    kernel_context_by_turn_id: { ...state.kernel_context_by_turn_id, [context.turn_id]: context },
  };
}

function reduceKernelOutcome(state: ExecutionState, event: ExecutionEventEnvelopeV1): ExecutionState {
  const payload = event.payload as KernelTurnOutcomeCommittedEvent;
  assertStrictKeys(payload, ['type', 'turn'], [], 'turn.outcome_committed payload');
  const turn = validateKernelTurn(payload.turn, 'outcome_committed', event.seq);
  const prior = ownRecordValue(state.kernel_turns_by_turn_id, turn.turn_id);
  const context = ownRecordValue(state.kernel_context_by_turn_id, turn.turn_id);
  if (prior === undefined || prior.state !== 'started' || context === undefined
      || prior.run_id !== turn.run_id || prior.objective_id !== turn.objective_id
      || prior.turn_index !== turn.turn_index) throw new Error('turn outcome requires durable start and context');
  if (turn.outcome?.turn_id !== turn.turn_id) throw new Error('turn outcome turn_id mismatch');
  return {
    ...state, ...applyCursor(state, event),
    kernel_turns_by_turn_id: { ...state.kernel_turns_by_turn_id, [turn.turn_id]: turn },
  };
}

function validateKernelTurn(
  value: KernelTurnRecordV1,
  expected: KernelTurnRecordV1['state'],
  seq: number,
): KernelTurnRecordV1 {
  assertStrictKeys(value, [
    'version', 'objective_id', 'run_id', 'turn_id', 'turn_index', 'state',
    'authority_fingerprint_sha256', 'journal_seq',
  ], ['outcome'], 'Kernel turn');
  if (value.version !== 1 || value.state !== expected) throw new Error('Kernel turn version/state mismatch');
  for (const field of ['objective_id', 'run_id', 'turn_id'] as const) assertNonEmpty(value[field], `Kernel turn.${field}`);
  if (!Number.isSafeInteger(value.turn_index) || value.turn_index <= 0) throw new Error('Kernel turn index must be positive');
  assertSha256(value.authority_fingerprint_sha256, 'Kernel turn authority fingerprint');
  if (value.journal_seq !== seq) throw new Error('Kernel turn journal_seq mismatch');
  if (expected === 'started' && value.outcome !== undefined) throw new Error('started turn cannot contain outcome');
  if (expected === 'outcome_committed') {
    if (value.outcome === undefined) throw new Error('committed turn requires outcome');
    validateProposedTurn(value.outcome);
  }
  return value;
}

function validateProposedTurn(value: ProposedTurn): void {
  assertPlainJson(value, 'proposed turn');
  const common = ['kind', 'turn_id', 'telemetry'];
  if (value.kind === 'calls') {
    assertStrictKeys(value, [...common, 'calls'], [], 'proposed calls turn');
    assertExactJsonArray(value.calls, 'proposed calls');
    const seen = new Set<string>();
    value.calls.forEach((call, index) => {
      assertStrictKeys(call, ['id', 'name', 'args'], [], `proposed call ${index}`);
      assertNonEmpty(call.id, `proposed call ${index}.id`); assertNonEmpty(call.name, `proposed call ${index}.name`);
      assertPlainJson(call.args, `proposed call ${index}.args`);
      if (seen.has(call.id)) throw new Error('proposed call IDs must be unique');
      seen.add(call.id);
    });
  } else if (value.kind === 'final_candidate') assertStrictKeys(value, [...common, 'text'], [], 'final candidate turn');
  else if (value.kind === 'send_failed') assertStrictKeys(value, [...common, 'error'], [], 'failed turn');
  else if (value.kind === 'idle') assertStrictKeys(value, common, [], 'idle turn');
  else throw new Error('unsupported proposed turn kind');
}

function reduceKernelCall(state: ExecutionState, event: ExecutionEventEnvelopeV1): ExecutionState {
  const payload = event.payload as KernelCommandEvent;
  assertStrictKeys(payload, ['type', 'call'], [], `${payload.type} payload`);
  const call = validateKernelCall(payload.call, event.seq);
  const prior = ownRecordValue(state.kernel_calls_by_call_id, call.call_id);
  const run = ownRecordValue(state.runs, call.run_id);
  const turn = ownRecordValue(state.kernel_turns_by_turn_id, call.turn_id);
  if (run === undefined || turn?.state !== 'outcome_committed' || turn.run_id !== call.run_id
      || run.objective_id !== call.objective_id) throw new Error('Kernel call binding is not active');
  const normalType = `command.${call.state === 'skipped' ? 'skipped' : call.state}`;
  const recoveryType = ['command.recovery_dispatched', 'command.reconcile_started'].includes(payload.type)
    ? call.state === 'dispatched'
    : payload.type === 'command.recovery_uncertain' ? call.state === 'uncertain' : false;
  if (payload.type !== normalType && !recoveryType) throw new Error('Kernel call state does not match event type');
  if (call.authorization_epoch !== run.authorization_epoch) throw new Error('Kernel call authorization epoch is stale');
  if (call.state === 'prepared' || (call.state === 'skipped' && prior === undefined)) {
    if (prior !== undefined) throw new Error('Kernel call identity is immutable');
    if (call.attempt !== 1 || call.envelope.attempt !== 1) throw new Error('prepared call must begin at attempt 1');
    const outcomeCall = turn.outcome?.kind === 'calls' ? turn.outcome.calls[call.ordinal] : undefined;
    if (outcomeCall === undefined || !sameValue(outcomeCall, call.call)) throw new Error('Kernel call does not match ordered outcome');
  } else {
    if (prior === undefined) throw new Error('Kernel call transition requires prepared state');
    if (call.state === 'skipped' && !['prepared', 'authorized', 'approval_required', 'dispatched'].includes(prior.state)) {
      throw new Error('invalid skipped transition');
    }
    if (!sameKernelCallIdentity(prior, call)) throw new Error('Kernel call immutable binding changed');
    if (call.state === 'authorized'
        && !['prepared', 'approval_required', 'authorized', 'dispatched', 'uncertain'].includes(prior.state)) {
      throw new Error('invalid authorized transition');
    }
    if (call.state === 'authorized' && ['authorized', 'prepared', 'approval_required'].includes(prior.state)
        && call.attempt !== prior.attempt) throw new Error('reauthorization must retain attempt');
    if (call.state === 'authorized' && ['dispatched', 'uncertain'].includes(prior.state)
        && (call.declaration.effect !== 'read' || call.attempt !== prior.attempt + 1)) {
      throw new Error('only readonly recovery may increment attempt');
    }
    if (call.state === 'dispatched' && payload.type === 'command.dispatched' && prior.state !== 'authorized') throw new Error('dispatch requires durable authorization');
    if (payload.type === 'command.recovery_dispatched'
        && (prior.state !== 'authorized' || call.declaration.effect !== 'read')) throw new Error('readonly recovery requires reauthorization');
    if (payload.type === 'command.reconcile_started'
        && (!['dispatched', 'uncertain'].includes(prior.state) || call.declaration.effect !== 'external'
          || call.attempt !== prior.attempt)) throw new Error('external recovery requires status reconciliation');
    if (call.state === 'uncertain' && !['dispatched'].includes(prior.state)) throw new Error('uncertain requires dispatched call');
  }
  const commandDelta = call.state === 'prepared' ? 1 : 0;
  return {
    ...state, ...applyCursor(state, event),
    runs: { ...state.runs, [run.run_id]: {
      ...run,
      state: call.state === 'uncertain' ? 'uncertain' : run.state,
      command_count: run.command_count + commandDelta,
      recovery_cursor: event.seq,
    } },
    kernel_calls_by_call_id: { ...state.kernel_calls_by_call_id, [call.call_id]: call },
  };
}

function validateKernelCall(value: KernelCallRecordV1, seq: number): KernelCallRecordV1 {
  assertStrictKeys(value, [
    'version', 'objective_id', 'run_id', 'turn_id', 'call_id', 'ordinal', 'call',
    'declaration', 'envelope', 'state', 'attempt', 'authorization_epoch',
    'authority_fingerprint_sha256', 'journal_seq',
  ], ['grant_proof', 'approval_id', 'reason'], 'Kernel call');
  if (value.version !== 1) throw new Error('Kernel call.version must be 1');
  for (const field of ['objective_id', 'run_id', 'turn_id', 'call_id'] as const) assertNonEmpty(value[field], `Kernel call.${field}`);
  if (!Number.isSafeInteger(value.ordinal) || value.ordinal < 0) throw new Error('Kernel call ordinal is invalid');
  if (!Number.isSafeInteger(value.attempt) || value.attempt <= 0) throw new Error('Kernel call attempt is invalid');
  assertRevision(value.authorization_epoch, 'Kernel call authorization_epoch');
  assertStrictKeys(value.call, ['id', 'name', 'args'], [], 'Kernel proposed call');
  assertNonEmpty(value.call.id, 'Kernel proposed call.id'); assertNonEmpty(value.call.name, 'Kernel proposed call.name');
  assertPlainJson(value.call.args, 'Kernel proposed call.args');
  if (value.call.id !== value.call_id) throw new Error('Kernel call ID mismatch');
  validateManagedDeclaration(value.declaration);
  const envelope = validateInvocationEnvelope(value.envelope);
  if (envelope.objective_id !== value.objective_id || envelope.run_id !== value.run_id
      || envelope.turn_id !== value.turn_id || envelope.call_id !== value.call_id
      || envelope.attempt !== value.attempt) throw new Error('Kernel call envelope binding mismatch');
  assertSha256(value.authority_fingerprint_sha256, 'Kernel call authority fingerprint');
  if (value.journal_seq !== seq) throw new Error('Kernel call journal_seq mismatch');
  if (value.grant_proof !== undefined) {
    assertStrictKeys(value.grant_proof, [
      'call_id', 'policy_epoch', 'deadline_at', 'token_sha256',
    ], [], 'authorization grant proof');
    if (value.grant_proof.call_id !== value.call_id) throw new Error('authorization grant proof call mismatch');
    assertNonEmpty(value.grant_proof.policy_epoch, 'authorization grant proof.policy_epoch');
    canonicalIsoMillis(value.grant_proof.deadline_at, 'authorization grant proof.deadline_at');
    assertSha256(value.grant_proof.token_sha256, 'authorization grant proof.token_sha256');
  }
  if (value.approval_id !== undefined) assertNonEmpty(value.approval_id, 'Kernel call.approval_id');
  if (value.reason !== undefined) assertNonEmpty(value.reason, 'Kernel call.reason');
  return value;
}

function validateManagedDeclaration(value: ManagedCommandDeclaration): void {
  assertStrictKeys(value, ['effect', 'idempotency', 'reconciliation'], ['sensitive_paths'], 'managed declaration');
  if (value.effect === 'read') {
    if (value.idempotency !== 'intrinsic' || value.reconciliation !== 'none') throw new Error('invalid readonly declaration');
  } else if (value.effect === 'external') {
    if (value.idempotency !== 'keyed' || value.reconciliation !== 'status_lookup') throw new Error('invalid external declaration');
  } else throw new Error('invalid managed declaration effect');
  if (value.sensitive_paths !== undefined) assertExactJsonArray(value.sensitive_paths, 'managed declaration.sensitive_paths');
}

function sameKernelCallIdentity(left: KernelCallRecordV1, right: KernelCallRecordV1): boolean {
  return left.objective_id === right.objective_id && left.run_id === right.run_id
    && left.turn_id === right.turn_id && left.call_id === right.call_id && left.ordinal === right.ordinal
    && sameValue(left.call, right.call) && sameValue(left.declaration, right.declaration)
    && left.envelope.idempotency_key === right.envelope.idempotency_key;
}

function reduceKernelApproval(state: ExecutionState, event: ExecutionEventEnvelopeV1): ExecutionState {
  const payload = event.payload as KernelApprovalEvent;
  assertStrictKeys(payload, ['type', 'approval'], [], `${payload.type} payload`);
  const approval = payload.approval;
  assertStrictKeys(approval, [
    'version', 'objective_id', 'run_id', 'call_id', 'approval_id', 'state',
    'authority_fingerprint_sha256', 'journal_seq',
  ], ['reason', 'resolution_request_id'], 'Kernel approval');
  if (approval.version !== 1) throw new Error('Kernel approval.version must be 1');
  for (const field of ['objective_id', 'run_id', 'call_id', 'approval_id'] as const) assertNonEmpty(approval[field], `Kernel approval.${field}`);
  assertSha256(approval.authority_fingerprint_sha256, 'Kernel approval authority fingerprint');
  if (approval.journal_seq !== event.seq) throw new Error('Kernel approval journal_seq mismatch');
  const call = ownRecordValue(state.kernel_calls_by_call_id, approval.call_id);
  if (call === undefined || call.run_id !== approval.run_id || call.objective_id !== approval.objective_id) throw new Error('approval call binding mismatch');
  const prior = ownRecordValue(state.kernel_approvals_by_id, approval.approval_id);
  if (payload.type === 'approval.requested') {
    if (approval.state !== 'requested' || approval.resolution_request_id !== undefined
        || prior !== undefined || call.state !== 'prepared') throw new Error('invalid approval request');
  } else {
    if (approval.state === 'requested' || prior?.state !== 'requested') throw new Error('invalid approval resolution');
    assertNonEmpty(approval.resolution_request_id, 'approval.resolution_request_id');
    const conflict = Object.values(state.kernel_approvals_by_id).some((candidate) =>
      candidate.resolution_request_id === approval.resolution_request_id
      && candidate.approval_id !== approval.approval_id);
    if (conflict) throw new Error('approval resolution request ID already exists');
  }
  const updatedCall: KernelCallRecordV1 = payload.type === 'approval.requested'
    ? { ...call, state: 'approval_required', approval_id: approval.approval_id }
    : call;
  return {
    ...state, ...applyCursor(state, event),
    kernel_calls_by_call_id: { ...state.kernel_calls_by_call_id, [call.call_id]: updatedCall },
    kernel_approvals_by_id: { ...state.kernel_approvals_by_id, [approval.approval_id]: approval },
  };
}

function reduceKernelControl(state: ExecutionState, event: ExecutionEventEnvelopeV1): ExecutionState {
  const payload = event.payload as KernelControlEvent;
  assertStrictKeys(payload, ['type', 'control'], [], 'kernel.control_committed payload');
  const control = payload.control;
  assertStrictKeys(control, [
    'version', 'objective_id', 'run_id', 'request_id', 'action', 'authorization_epoch',
    'authority_fingerprint_sha256', 'journal_seq',
  ], ['reason'], 'Kernel control');
  if (control.version !== 1) throw new Error('Kernel control.version must be 1');
  for (const field of ['objective_id', 'run_id', 'request_id'] as const) assertNonEmpty(control[field], `Kernel control.${field}`);
  assertRevision(control.authorization_epoch, 'Kernel control.authorization_epoch');
  assertSha256(control.authority_fingerprint_sha256, 'Kernel control authority fingerprint');
  if (control.journal_seq !== event.seq) throw new Error('Kernel control journal_seq mismatch');
  const priorControl = ownRecordValue(state.kernel_controls_by_request_id, control.request_id);
  if (priorControl !== undefined) throw new Error('control request ID already exists');
  const run = ownRecordValue(state.runs, control.run_id);
  if (run === undefined || run.objective_id !== control.objective_id || TERMINAL_RUN_STATES.includes(run.state)) throw new Error('control requires active Run');
  const epochAdvances = ['cancel', 'revoke', 'deadline'].includes(control.action);
  const expectedEpoch = run.authorization_epoch + (epochAdvances ? 1 : 0);
  if (control.authorization_epoch !== expectedEpoch) throw new Error('control authorization epoch mismatch');
  let runState: RunState = run.state;
  if (control.action === 'pause') runState = 'paused';
  if (control.action === 'resume') runState = 'running';
  if (control.action === 'reconcile') {
    const unresolved = Object.values(state.kernel_calls_by_call_id).some((call) =>
      call.run_id === run.run_id && state.command_receipts_by_call_id[call.call_id] === undefined
      && ['prepared', 'authorized', 'dispatched', 'uncertain', 'approval_required'].includes(call.state));
    runState = unresolved ? 'uncertain' : 'running';
  }
  if (control.action === 'cancel' || control.action === 'revoke' || control.action === 'deadline') {
    const unresolvedExternal = Object.values(state.kernel_calls_by_call_id).some((call) =>
      call.run_id === run.run_id && call.declaration.effect === 'external'
      && (call.state === 'dispatched' || call.state === 'uncertain'))
      || (() => { const delivery = state.kernel_deliveries_by_run_id[run.run_id];
        return delivery !== undefined && ['dispatched', 'uncertain'].includes(delivery.state); })();
    runState = unresolvedExternal ? 'uncertain' : run.state;
  }
  const terminationIntent = ['cancel', 'revoke', 'deadline'].includes(control.action)
    ? {
        action: control.action as 'cancel' | 'revoke' | 'deadline',
        request_id: control.request_id,
        reason: control.reason ?? control.action,
      }
    : run.termination_intent;
  return {
    ...state, ...applyCursor(state, event),
    runs: { ...state.runs, [run.run_id]: {
      ...run, state: runState, authorization_epoch: control.authorization_epoch,
      recovery_cursor: event.seq,
      ...(terminationIntent === undefined ? {} : { termination_intent: terminationIntent }),
    } },
    kernel_controls_by_request_id: { ...state.kernel_controls_by_request_id, [control.request_id]: control },
  };
}

function reduceKernelDelivery(state: ExecutionState, event: ExecutionEventEnvelopeV1): ExecutionState {
  const payload = event.payload as KernelDeliveryEvent;
  assertStrictKeys(payload, ['type', 'delivery'], [], `${payload.type} payload`);
  const value = payload.delivery;
  assertStrictKeys(value, [
    'version', 'objective_id', 'run_id', 'turn_id', 'delivery_id', 'binding_ref',
    'request_sha256', 'envelope', 'state', 'authorization_epoch',
    'authority_fingerprint_sha256', 'journal_seq',
  ], ['declaration', 'grant_proof', 'receipt', 'reason'], 'Kernel delivery');
  if (value.version !== 1) throw new Error('Kernel delivery.version must be 1');
  for (const field of ['objective_id', 'run_id', 'turn_id', 'delivery_id', 'binding_ref'] as const) {
    assertNonEmpty(value[field], `Kernel delivery.${field}`);
  }
  assertSha256(value.request_sha256, 'Kernel delivery request digest');
  assertSha256(value.authority_fingerprint_sha256, 'Kernel delivery authority fingerprint');
  if (value.journal_seq !== event.seq) throw new Error('Kernel delivery journal_seq mismatch');
  assertRevision(value.authorization_epoch, 'Kernel delivery authorization_epoch');
  const envelope = validateInvocationEnvelope(value.envelope);
  if (envelope.call_id !== value.delivery_id || envelope.run_id !== value.run_id
      || envelope.turn_id !== value.turn_id || envelope.objective_id !== value.objective_id
      || envelope.idempotency_key !== value.request_sha256) {
    throw new Error('Kernel delivery envelope binding mismatch');
  }
  const run = ownRecordValue(state.runs, value.run_id);
  const turn = ownRecordValue(state.kernel_turns_by_turn_id, value.turn_id);
  if (run === undefined || run.objective_id !== value.objective_id
      || turn?.outcome?.kind !== 'final_candidate' || turn.run_id !== value.run_id
      || run.delivery_binding_ref !== value.binding_ref || TERMINAL_RUN_STATES.includes(run.state)) {
    throw new Error('Kernel delivery binding is not active');
  }
  const prior = ownRecordValue(state.kernel_deliveries_by_run_id, value.run_id);
  if (value.authorization_epoch !== run.authorization_epoch
      && !(prior !== undefined && ['dispatched', 'uncertain'].includes(prior.state)
        && value.authorization_epoch === prior.authorization_epoch)) {
    throw new Error('Kernel delivery authorization epoch is stale');
  }
  const expectedState = payload.type === 'delivery.prepared' ? 'prepared'
    : payload.type === 'delivery.authorized' ? 'authorized'
    : payload.type === 'delivery.uncertain' ? 'uncertain'
      : payload.type === 'delivery.receipt_committed' ? 'receipt_committed' : 'dispatched';
  if (value.state !== expectedState) throw new Error('Kernel delivery event/state mismatch');
  if (prior === undefined) {
    if (payload.type !== 'delivery.prepared') throw new Error('Kernel delivery must begin prepared');
  } else {
    const identity = (record: KernelDeliveryRecordV1) => ({
      objective_id: record.objective_id, run_id: record.run_id, turn_id: record.turn_id,
      delivery_id: record.delivery_id, binding_ref: record.binding_ref,
      request_sha256: record.request_sha256, envelope: record.envelope,
    });
    if (!sameValue(identity(prior), identity(value))) throw new Error('Kernel delivery immutable binding changed');
    if (payload.type === 'delivery.authorized' && prior.state !== 'prepared') throw new Error('delivery authorization requires prepared');
    if (payload.type === 'delivery.dispatched' && prior.state !== 'authorized') throw new Error('delivery dispatch requires authorization');
    if (payload.type === 'delivery.reconcile_started' && !['dispatched', 'uncertain'].includes(prior.state)) {
      throw new Error('delivery reconciliation requires dispatched or uncertain');
    }
    if (payload.type === 'delivery.uncertain' && prior.state !== 'dispatched') throw new Error('delivery uncertain requires dispatched');
    if (payload.type === 'delivery.receipt_committed' && prior.state !== 'dispatched') throw new Error('delivery receipt requires dispatched');
  }
  if (value.state === 'receipt_committed') {
    assertStrictKeys(value.receipt, ['message_id', 'seq'], [], 'delivery receipt');
    assertNonEmpty(value.receipt.message_id, 'delivery receipt.message_id');
    assertRevision(value.receipt.seq, 'delivery receipt.seq');
  } else if (value.receipt !== undefined) throw new Error('non-terminal delivery cannot contain receipt');
  if (['authorized', 'dispatched', 'uncertain', 'receipt_committed'].includes(value.state)) {
    assertStrictKeys(value.declaration, ['effect', 'idempotency', 'reconciliation'], ['sensitive_paths'], 'delivery declaration');
    if (value.declaration.effect !== 'read' || value.declaration.idempotency !== 'intrinsic'
        || value.declaration.reconciliation !== 'none' || value.declaration.sensitive_paths !== undefined) {
      throw new Error('delivery declaration does not match the locked policy carrier');
    }
    assertStrictKeys(value.grant_proof, ['call_id', 'policy_epoch', 'deadline_at', 'token_sha256'], [], 'delivery grant proof');
    if (value.grant_proof.call_id !== value.delivery_id) throw new Error('delivery grant proof call mismatch');
    assertNonEmpty(value.grant_proof.policy_epoch, 'delivery grant policy epoch');
    canonicalIsoMillis(value.grant_proof.deadline_at, 'delivery grant deadline');
    if (value.grant_proof.deadline_at !== value.envelope.deadline_at) throw new Error('delivery grant deadline mismatch');
    assertSha256(value.grant_proof.token_sha256, 'delivery grant token hash');
  }
  if (value.state === 'uncertain') assertNonEmpty(value.reason, 'delivery uncertain reason');
  const runState: RunState = value.state === 'uncertain' ? 'uncertain' : 'awaiting_delivery';
  return {
    ...state, ...applyCursor(state, event),
    runs: { ...state.runs, [run.run_id]: { ...run, state: runState, recovery_cursor: event.seq } },
    kernel_deliveries_by_run_id: { ...state.kernel_deliveries_by_run_id, [run.run_id]: immutableClone(value) },
  };
}

function assertStrictKeys(
  value: unknown,
  required: readonly string[],
  optional: readonly string[],
  field: string,
): asserts value is Record<string, unknown> {
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(`${field} must be a plain object`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.getOwnPropertySymbols(value).length > 0) throw new Error(`${field} has symbol keys`);
  for (const [key, descriptor] of Object.entries(descriptors)) {
    if (!descriptor.enumerable || !('value' in descriptor)) {
      throw new Error(`${field}.${key} must be an enumerable data property`);
    }
    if (descriptor.value === undefined) throw new Error(`${field}.${key} must not be undefined`);
  }
  const keys = Object.keys(value);
  for (const key of required) {
    if (!keys.includes(key)) throw new Error(`${field} is missing ${key}`);
  }
  for (const key of keys) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw new Error(`${field} has unknown key ${key}`);
    }
  }
}

function assertPlainJson(value: unknown, field: string, seen = new Set<object>()): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return;
  if (Array.isArray(value)) {
    assertExactJsonArray(value, field);
    if (seen.has(value)) throw new Error(`${field} must not contain cycles`);
    seen.add(value);
    if (Object.keys(value).length !== value.length) throw new Error(`${field} must not be sparse`);
    value.forEach((item, index) => assertPlainJson(item, `${field}[${index}]`, seen));
    seen.delete(value);
    return;
  }
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error(`${field} must contain only plain JSON values`);
  }
  if (seen.has(value)) throw new Error(`${field} must not contain cycles`);
  seen.add(value);
  assertStrictKeys(value, Object.keys(value), [], field);
  for (const [key, nested] of Object.entries(value)) assertPlainJson(nested, `${field}.${key}`, seen);
  seen.delete(value);
}

function assertExactJsonArray(value: unknown, field: string): asserts value is unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
      || Object.getOwnPropertySymbols(value).length > 0 || Object.keys(value).length !== value.length) {
    throw new Error(`${field} must be an exact dense array`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = descriptors[String(index)];
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)
        || descriptor.value === undefined) {
      throw new Error(`${field}[${index}] must be an enumerable data property`);
    }
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (key !== 'length' && !/^(0|[1-9]\d*)$/.test(key)) {
      throw new Error(`${field} has unknown array key ${key}`);
    }
  }
}

function validateInvocationEnvelope(value: unknown): InvocationEnvelopeV1 {
  assertStrictKeys(value, [
    'version', 'objective_id', 'run_id', 'turn_id', 'call_id', 'attempt',
    'idempotency_key', 'deadline_at', 'fence_token',
  ], [], 'command receipt envelope');
  if (value.version !== 1) throw new Error('command receipt envelope.version must be 1');
  for (const field of [
    'objective_id', 'run_id', 'turn_id', 'call_id', 'idempotency_key',
    'deadline_at', 'fence_token',
  ] as const) assertNonEmpty(value[field], `command receipt envelope.${field}`);
  if (!Number.isSafeInteger(value.attempt) || (value.attempt as number) <= 0) {
    throw new Error('command receipt envelope.attempt must be a positive safe integer');
  }
  canonicalIsoMillis(value.deadline_at, 'command receipt envelope.deadline_at');
  return value as unknown as InvocationEnvelopeV1;
}

function validateCommandReceipt(value: unknown, callId: string): CommandReceipt {
  assertStrictKeys(value, ['kind', 'call_id'], ['result', 'error'], 'command receipt result');
  if (value.call_id !== callId) throw new Error('command receipt result call_id mismatch');
  if (value.kind === 'succeeded') {
    if (!Object.hasOwn(value, 'result') || Object.hasOwn(value, 'error')) {
      throw new Error('succeeded command receipt requires only result');
    }
    assertPlainJson(value.result, 'command receipt result.result');
    return value as unknown as CommandReceipt;
  }
  if (value.kind === 'rejected') {
    if (!Object.hasOwn(value, 'error') || Object.hasOwn(value, 'result')) {
      throw new Error('rejected command receipt requires only error');
    }
    assertNonEmpty(value.error, 'command receipt result.error');
    return value as unknown as CommandReceipt;
  }
  throw new Error('command receipt result.kind is unsupported');
}

function reduceCommandReceiptCommitted(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as unknown;
  assertStrictKeys(payload, ['type', 'receipt'], [], 'command.receipt_committed payload');
  if (payload.type !== 'command.receipt_committed') throw new Error('command receipt type mismatch');
  const receipt = payload.receipt;
  assertStrictKeys(
    receipt,
    ['version', 'command', 'envelope', 'declaration', 'sanitization', 'receipt'],
    [],
    'command receipt',
  );
  if (receipt.version !== 1) throw new Error('command receipt.version must be 1');
  assertStrictKeys(receipt.command, ['name', 'args'], [], 'command receipt.command');
  assertNonEmpty(receipt.command.name, 'command receipt.command.name');
  assertPlainJson(receipt.command.args, 'command receipt.command.args');
  const envelope = validateInvocationEnvelope(receipt.envelope);
  assertStrictKeys(
    receipt.declaration,
    ['effect', 'idempotency', 'reconciliation'],
    ['sensitive_paths'],
    'command receipt.declaration',
  );
  if (!['read', 'external'].includes(receipt.declaration.effect as string)
      || !['intrinsic', 'keyed', 'none'].includes(receipt.declaration.idempotency as string)
      || !['status_lookup', 'none'].includes(receipt.declaration.reconciliation as string)) {
    throw new Error('command receipt declaration is unsupported');
  }
  if (receipt.declaration.effect === 'read'
      && (receipt.declaration.idempotency !== 'intrinsic'
        || receipt.declaration.reconciliation !== 'none')) {
    throw new Error('managed read declaration must be intrinsic with no reconciliation');
  }
  if (receipt.declaration.effect === 'external'
      && (receipt.declaration.idempotency !== 'keyed'
        || receipt.declaration.reconciliation !== 'status_lookup')) {
    throw new Error('managed external declaration must be keyed with status lookup');
  }
  if (receipt.declaration.sensitive_paths !== undefined) {
    if (!Array.isArray(receipt.declaration.sensitive_paths)) {
      throw new Error('command receipt declaration sensitive_paths must be an array');
    }
    receipt.declaration.sensitive_paths.forEach((path, index) =>
      assertNonEmpty(path, `command receipt declaration sensitive_paths[${index}]`));
  }
  assertStrictKeys(
    receipt.sanitization,
    ['version', 'credential_keys'],
    [],
    'command receipt.sanitization',
  );
  if (receipt.sanitization.version !== 1
      || !Array.isArray(receipt.sanitization.credential_keys)) {
    throw new Error('command receipt sanitization metadata is invalid');
  }
  const credentialKeys = receipt.sanitization.credential_keys.map((key, index) => {
    assertNonEmpty(key, `command receipt sanitization credential_keys[${index}]`);
    if (key !== key.toLowerCase()) {
      throw new Error('command receipt sanitization credential keys must be lowercase');
    }
    return key;
  });
  if (new Set(credentialKeys).size !== credentialKeys.length
      || [...credentialKeys].sort().some((key, index) => key !== credentialKeys[index])) {
    throw new Error('command receipt sanitization credential keys must be sorted and unique');
  }
  validateCommandReceipt(receipt.receipt, envelope.call_id);
  assertCommandReceiptSanitized(
    receipt.command.args,
    receipt.receipt as unknown as CommandReceipt,
    receipt.declaration as unknown as ManagedCommandDeclaration,
    new Set(credentialKeys),
  );
  const run = ownRecordValue(state.runs, envelope.run_id);
  if (run === undefined) throw new Error('command receipt references an unknown Run');
  if (run.objective_id !== envelope.objective_id) throw new Error('command receipt objective/run mismatch');
  if (event.aggregate_id !== envelope.objective_id || event.causation_id !== envelope.call_id) {
    throw new Error('command receipt envelope IDs do not match call binding');
  }
  if (ownRecordValue(state.command_receipts_by_call_id, envelope.call_id) !== undefined) {
    throw new Error(`command receipt for call_id ${envelope.call_id} already exists`);
  }
  const committed = {
    ...(receipt as unknown as CommandReceiptRecordV1),
    command_receipt_event_id: event.event_id,
    journal_seq: event.seq,
  };
  return {
    ...state,
    ...applyCursor(state, event),
    command_receipts_by_call_id: {
      ...state.command_receipts_by_call_id,
      [envelope.call_id]: committed,
    },
  };
}

function assertCommandReceiptSanitized(
  args: unknown,
  receipt: CommandReceipt,
  declaration: ManagedCommandDeclaration,
  credentialKeys: ReadonlySet<string>,
): void {
  for (const path of declaration.sensitive_paths ?? []) {
    if (path === '/error') {
      if (receipt.kind !== 'rejected' || receipt.error !== '[REDACTED]') {
        throw new Error('command receipt contains unsanitized sensitive path /error');
      }
      continue;
    }
    if (readJsonPointer(args, path) !== '[REDACTED]') {
      throw new Error(`command receipt contains unsanitized sensitive path ${path} in args`);
    }
    if (receipt.kind === 'succeeded' && readJsonPointer(receipt.result, path) !== '[REDACTED]') {
      throw new Error(`command receipt contains unsanitized sensitive path ${path} in result`);
    }
  }
  assertCredentialKeysSanitized(args, credentialKeys, 'command args');
  if (receipt.kind === 'succeeded') {
    assertCredentialKeysSanitized(receipt.result, credentialKeys, 'command result');
  }
}

function readJsonPointer(value: unknown, pointer: string): unknown {
  if (!pointer.startsWith('/') || pointer === '/') {
    throw new Error(`command receipt sensitive path ${pointer} is invalid`);
  }
  let current = value;
  for (const encoded of pointer.slice(1).split('/')) {
    if (/~(?:[^01]|$)/.test(encoded)) {
      throw new Error(`command receipt sensitive path ${pointer} is invalid`);
    }
    const key = encoded.replace(/~1/g, '/').replace(/~0/g, '~');
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, key)) {
      throw new Error(`command receipt sensitive path ${pointer} is missing`);
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function assertCredentialKeysSanitized(
  value: unknown,
  credentialKeys: ReadonlySet<string>,
  field: string,
): void {
  if (Array.isArray(value)) {
    value.forEach((nested) => assertCredentialKeysSanitized(nested, credentialKeys, field));
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const [key, nested] of Object.entries(value)) {
    if (credentialKeys.has(key.toLowerCase()) && nested !== '[REDACTED]') {
      throw new Error(`${field} contains unsanitized credential key ${key}`);
    }
    assertCredentialKeysSanitized(nested, credentialKeys, field);
  }
}

function reduceObservationReceiptCommitted(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as unknown;
  assertStrictKeys(payload, ['type', 'receipt'], [], 'observation.receipt_committed payload');
  if (payload.type !== 'observation.receipt_committed') throw new Error('observation type mismatch');
  const receipt = payload.receipt;
  assertStrictKeys(receipt, [
    'version', 'objective_id', 'run_id', 'turn_id', 'call_id', 'command_name',
    'command_receipt_event_id', 'serialized', 'serialized_bytes', 'source_bytes',
    'source_sha256', 'truncated',
  ], [], 'observation receipt');
  if (receipt.version !== 1) throw new Error('observation receipt.version must be 1');
  for (const field of [
    'objective_id', 'run_id', 'turn_id', 'call_id', 'command_name',
    'command_receipt_event_id', 'serialized', 'source_sha256',
  ] as const) assertNonEmpty(receipt[field], `observation receipt.${field}`);
  if (ownRecordValue(state.observation_receipts_by_call_id, receipt.call_id as string) !== undefined) {
    throw new Error(`observation for call_id ${receipt.call_id as string} already exists`);
  }
  if (!/^[a-f0-9]{64}$/.test(receipt.source_sha256 as string)) {
    throw new Error('observation receipt.source_sha256 must be lowercase SHA-256');
  }
  for (const field of ['serialized_bytes', 'source_bytes'] as const) {
    if (!Number.isSafeInteger(receipt[field]) || (receipt[field] as number) < 0) {
      throw new Error(`observation receipt.${field} must be a nonnegative safe integer`);
    }
  }
  if (typeof receipt.truncated !== 'boolean') throw new Error('observation receipt.truncated must be boolean');
  if (Buffer.byteLength(receipt.serialized as string, 'utf8') !== receipt.serialized_bytes) {
    throw new Error('observation receipt serialized byte count mismatch');
  }
  if ((receipt.serialized_bytes as number) > (receipt.source_bytes as number)) {
    throw new Error('observation receipt serialized bytes exceed source bytes');
  }
  if (receipt.truncated !== ((receipt.serialized_bytes as number) < (receipt.source_bytes as number))) {
    throw new Error('observation receipt truncated flag does not match byte lengths');
  }
  let document: unknown;
  try {
    document = JSON.parse(receipt.serialized as string);
  } catch {
    throw new Error('observation receipt serialized must be valid JSON');
  }
  try {
    assertStrictKeys(document, [
      'version', 'run_id', 'turn_id', 'call_id', 'command', 'receipt', 'truncated',
    ], [], 'observation document');
    if (document.version !== 1 || document.run_id !== receipt.run_id
        || document.turn_id !== receipt.turn_id || document.call_id !== receipt.call_id
        || document.truncated !== receipt.truncated) {
      throw new Error('binding mismatch');
    }
    assertStrictKeys(document.command, ['name', 'args'], [], 'observation document.command');
    if (document.command.name !== receipt.command_name) throw new Error('command mismatch');
    assertStrictKeys(
      document.receipt,
      ['kind', 'call_id'],
      ['result', 'error'],
      'observation document.receipt',
    );
    if (document.receipt.call_id !== receipt.call_id
        || !['succeeded', 'rejected'].includes(document.receipt.kind as string)) {
      throw new Error('receipt mismatch');
    }
    if (document.receipt.kind === 'succeeded') {
      if (!Object.hasOwn(document.receipt, 'result') || Object.hasOwn(document.receipt, 'error')) {
        throw new Error('outcome mismatch');
      }
    } else if (!Object.hasOwn(document.receipt, 'error')
        || Object.hasOwn(document.receipt, 'result')) {
      throw new Error('outcome mismatch');
    }
    if (receipt.truncated === true) {
      const outcome = document.receipt.kind === 'succeeded'
        ? document.receipt.result
        : document.receipt.error;
      if (document.command.args !== '[TRUNCATED]' || outcome !== '[TRUNCATED]') {
        throw new Error('truncation marker mismatch');
      }
    }
  } catch (error) {
    throw new Error(`observation receipt serialized minimum structure is invalid: ${(error as Error).message}`);
  }
  const command = ownRecordValue(state.command_receipts_by_call_id, receipt.call_id as string);
  if (command === undefined) throw new Error('observation references an unknown call');
  const envelope = command.envelope;
  if (receipt.objective_id !== envelope.objective_id
      || receipt.run_id !== envelope.run_id
      || receipt.turn_id !== envelope.turn_id
      || receipt.command_name !== command.command.name
      || receipt.command_receipt_event_id !== command.command_receipt_event_id) {
    throw new Error('observation receipt binding does not match durable command receipt');
  }
  if (event.aggregate_id !== envelope.objective_id || event.causation_id !== envelope.call_id) {
    throw new Error('observation event envelope IDs do not match call binding');
  }
  const projected: ProjectedObservationV1 = {
    ...(receipt as unknown as ObservationReceiptRecordV1),
    observation_event_id: event.event_id,
    journal_seq: event.seq,
  };
  const current = ownRecordValue(state.context_projections_by_run_id, envelope.run_id) ?? {
    version: 1 as const,
    run_id: envelope.run_id,
    observations: [],
  };
  return {
    ...state,
    ...applyCursor(state, event),
    observation_receipts_by_call_id: {
      ...state.observation_receipts_by_call_id,
      [envelope.call_id]: projected,
    },
    context_projections_by_run_id: {
      ...state.context_projections_by_run_id,
      [envelope.run_id]: {
        ...current,
        observations: [...current.observations, projected],
      },
    },
  };
}

function assertEvidenceCommon(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
  evidence: Record<string, unknown>,
  idField: 'evidence_id' | 'progress_id',
): void {
  if (evidence.version !== 1) throw new Error('attested evidence.version must be 1');
  for (const field of [
    idField, 'objective_id', 'run_id', 'verifier_id', 'fingerprint_domain',
    'fingerprint_sha256', 'authority_fingerprint_sha256',
  ]) assertNonEmpty(evidence[field], `attested evidence.${field}`);
  assertRevision(evidence.fingerprint_version, 'attested evidence.fingerprint_version');
  if (evidence.fingerprint_version === 0) {
    throw new Error('attested evidence.fingerprint_version must be positive');
  }
  if (!/^[a-f0-9]{64}$/.test(evidence.fingerprint_sha256 as string)
      || !/^[a-f0-9]{64}$/.test(evidence.authority_fingerprint_sha256 as string)) {
    throw new Error('attested evidence fingerprints must be lowercase SHA-256');
  }
  if (evidence.journal_seq !== event.seq) {
    throw new Error('attested evidence journal_seq must be assigned by append');
  }
  const objective = ownRecordValue(state.objectives, evidence.objective_id as string);
  const run = ownRecordValue(state.runs, evidence.run_id as string);
  if (objective === undefined || run === undefined || run.objective_id !== objective.objective_id) {
    throw new Error('attested evidence references an invalid Objective/Run');
  }
  assertStrictKeys(evidence.source, ['event_id', 'journal_seq', 'event_family', 'receipt_id'], [], 'evidence source');
  assertNonEmpty(evidence.source.event_id, 'evidence source.event_id');
  assertNonEmpty(evidence.source.event_family, 'evidence source.event_family');
  assertNonEmpty(evidence.source.receipt_id, 'evidence source.receipt_id');
  assertRevision(evidence.source.journal_seq, 'evidence source.journal_seq');
  if (evidence.source.journal_seq >= event.seq
      || ownRecordValue(state.event_seq_by_id, evidence.source.event_id as string)
        !== evidence.source.journal_seq
      || ownRecordValue(state.event_type_by_id, evidence.source.event_id as string)
        !== evidence.source.event_family) {
    throw new Error('attested evidence source is not a prior durable event');
  }
  if (event.aggregate_id !== objective.objective_id) {
    throw new Error('attested evidence aggregate does not match Objective');
  }
}

function reduceCompletionEvidenceAttested(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as unknown;
  assertStrictKeys(payload, ['type', 'evidence'], [], 'completion.evidence_attested payload');
  const evidence = payload.evidence;
  assertStrictKeys(evidence, [
    'version', 'evidence_id', 'objective_id', 'run_id', 'call_id', 'requirement_id',
    'kind', 'subject', 'source_revision', 'verifier_id', 'fingerprint_domain',
    'fingerprint_version', 'fingerprint_sha256', 'proof_key', 'attested_state', 'source',
    'authority_fingerprint_sha256', 'journal_seq',
  ], [], 'completion evidence');
  assertEvidenceCommon(state, event, evidence, 'evidence_id');
  assertNonEmpty(evidence.call_id, 'completion evidence.call_id');
  assertNonEmpty(evidence.requirement_id, 'completion evidence.requirement_id');
  assertNonEmpty(evidence.proof_key, 'completion evidence.proof_key');
  assertRevision(evidence.source_revision, 'completion evidence.source_revision');
  const objective = ownRecordValue(state.objectives, evidence.objective_id as string)!;
  if (objective.active_run_id !== evidence.run_id) {
    throw new Error('completion evidence must belong to the Objective active Run');
  }
  const subject = normalizeSubject(evidence.subject as ObjectiveSubjectV1, 'completion evidence.subject');
  if (!sameValue(subject, objective.subject)) throw new Error('completion evidence subject mismatch');
  const requirement = objective.completion.requirements.find(
    (entry) => entry.requirement_id === evidence.requirement_id,
  );
  if (requirement === undefined) throw new Error('completion evidence does not match live requirement');
  assertStrictKeys(
    evidence.attested_state,
    evidence.kind === 'delivery_receipt'
      ? ['kind', 'state', 'delivery_binding_ref']
      : evidence.kind === 'verification_receipt'
        ? ['kind', 'state', 'verdict']
        : ['kind', 'state'],
    [],
    'completion evidence.attested_state',
  );
  assertNonEmpty(evidence.attested_state.state, 'completion evidence.attested_state.state');
  const expectedStateKind = evidence.kind === 'delivery_receipt'
    ? 'delivered'
    : evidence.kind === 'verification_receipt' ? 'verified' : 'task_terminal';
  if (evidence.attested_state.kind !== expectedStateKind
      || (evidence.kind === 'verification_receipt' && evidence.attested_state.verdict !== 'passed')
      || (requirement.expected_state !== undefined
        && evidence.attested_state.state !== requirement.expected_state)) {
    throw new Error('completion evidence attested_state does not match requirement kind/state');
  }
  if (evidence.kind === 'delivery_receipt') {
    assertNonEmpty(evidence.attested_state.delivery_binding_ref, 'delivery binding');
  }
  const activeRun = ownRecordValue(state.runs, evidence.run_id as string)!;
  const normalizedEvidence = immutableClone(evidence as unknown as AttestedEvidenceV1);
  if (!matchesCompletionRequirementMechanically({
    evidence: normalizedEvidence,
    requirement,
    objective_subject: objective.subject,
    admitted_source_revision: objective.admitted_source_revision,
    active_run_id: objective.active_run_id,
    contract_delivery_binding_ref: objective.completion.delivery_binding_ref,
    run_delivery_binding_ref: activeRun.delivery_binding_ref,
  })) {
    throw new Error('completion evidence does not match live requirement and active Run binding');
  }
  assertNewId(state.completion_evidence_by_id, evidence.evidence_id as string, 'evidence_id');
  const proofOwner = ownRecordValue(state.completion_evidence_id_by_proof_key, evidence.proof_key as string);
  if (proofOwner !== undefined) {
    throw new Error(`completion proof ${evidence.proof_key as string} already attests evidence ${proofOwner}`);
  }
  return {
    ...state,
    ...applyCursor(state, event),
    completion_evidence_by_id: {
      ...state.completion_evidence_by_id,
      [evidence.evidence_id as string]: normalizedEvidence,
    },
    completion_evidence_id_by_proof_key: {
      ...state.completion_evidence_id_by_proof_key,
      [evidence.proof_key as string]: evidence.evidence_id as string,
    },
  };
}

const PROGRESS_KINDS: readonly ProgressEvidenceKindV1[] = [
  'objective_transition', 'step_transition', 'external_version', 'artifact_ref',
  'verification_receipt', 'required_delivery_receipt',
];

export function progressEvidenceNoveltyKey(evidence: ProgressEvidenceV1): string {
  const domain = evidence.kind === 'objective_transition'
    ? [evidence.from_state, evidence.to_state, evidence.transition_revision]
    : evidence.kind === 'step_transition'
      ? [evidence.step_id, evidence.from_state, evidence.to_state, evidence.step_revision]
      : evidence.kind === 'external_version'
        ? [evidence.external_domain, evidence.external_subject, evidence.source_revision]
        : evidence.kind === 'artifact_ref'
          ? [evidence.artifact_ref, evidence.content_sha256]
          : [evidence.proof_key, evidence.source.event_id, evidence.source.receipt_id];
  return JSON.stringify([evidence.kind, domain]);
}

function reduceProgressEvidenceAttested(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as unknown;
  assertStrictKeys(payload, ['type', 'evidence'], [], 'progress.evidence_attested payload');
  const evidence = payload.evidence;
  const common = [
    'version', 'progress_id', 'objective_id', 'run_id', 'kind', 'verifier_id',
    'fingerprint_domain', 'fingerprint_version', 'fingerprint_sha256', 'proof_key', 'source',
    'authority_fingerprint_sha256', 'journal_seq',
  ];
  const variants: Record<ProgressEvidenceKindV1, readonly string[]> = {
    objective_transition: ['from_state', 'to_state', 'transition_revision'],
    step_transition: ['step_id', 'from_state', 'to_state', 'step_revision'],
    external_version: ['external_domain', 'external_subject', 'source_revision'],
    artifact_ref: ['artifact_ref', 'content_sha256'],
    verification_receipt: ['receipt_id'],
    required_delivery_receipt: ['receipt_id'],
  };
  assertRecord(evidence, 'progress evidence');
  if (!PROGRESS_KINDS.includes(evidence.kind as ProgressEvidenceKindV1)) {
    throw new Error('progress evidence kind is unsupported');
  }
  assertStrictKeys(evidence, [...common, ...variants[evidence.kind as ProgressEvidenceKindV1]], [], 'progress evidence');
  assertEvidenceCommon(state, event, evidence, 'progress_id');
  for (const [key, value] of Object.entries(evidence)) {
    if (typeof value === 'string' && !['kind'].includes(key)) assertNonEmpty(value, `progress evidence.${key}`);
  }
  if (evidence.kind === 'external_version') assertRevision(evidence.source_revision, 'progress source_revision');
  if (evidence.kind === 'objective_transition') assertRevision(evidence.transition_revision, 'transition_revision');
  if (evidence.kind === 'step_transition') assertRevision(evidence.step_revision, 'step_revision');
  if (evidence.kind === 'artifact_ref'
      && !/^[a-f0-9]{64}$/.test(evidence.content_sha256 as string)) {
    throw new Error('artifact content_sha256 must be lowercase SHA-256');
  }
  assertNonEmpty(evidence.proof_key, 'progress evidence.proof_key');
  assertNewId(state.progress_evidence_by_id, evidence.progress_id as string, 'progress_id');
  return {
    ...state,
    ...applyCursor(state, event),
    progress_evidence_by_id: {
      ...state.progress_evidence_by_id,
      [evidence.progress_id as string]: evidence as unknown as ProgressEvidenceV1,
    },
  };
}

function reduceTurnProgressFinished(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as unknown;
  assertStrictKeys(payload, ['type', 'progress'], [], 'turn.progress_finished payload');
  const progress = payload.progress;
  assertStrictKeys(progress, [
    'version', 'objective_id', 'run_id', 'turn_id', 'evidence_ids', 'novel_evidence_keys',
    'novel_evidence_count', 'no_progress_streak', 'stop_reason',
    'authority_fingerprint_sha256', 'journal_seq',
  ], [], 'turn progress');
  if (progress.version !== 1 || progress.journal_seq !== event.seq) {
    throw new Error('turn progress version/cursor mismatch');
  }
  if (!/^[a-f0-9]{64}$/.test(progress.authority_fingerprint_sha256 as string)) {
    throw new Error('turn progress authority fingerprint must be lowercase SHA-256');
  }
  for (const field of ['objective_id', 'run_id', 'turn_id']) {
    assertNonEmpty(progress[field], `turn progress.${field}`);
  }
  if (!Array.isArray(progress.evidence_ids) || !Array.isArray(progress.novel_evidence_keys)) {
    throw new Error('turn progress evidence IDs/keys must be arrays');
  }
  if (new Set(progress.evidence_ids).size !== progress.evidence_ids.length) {
    throw new Error('turn progress evidence IDs must be unique');
  }
  if (ownRecordValue(state.turn_progress_by_turn_id, progress.turn_id as string) !== undefined) {
    throw new Error('turn progress is already finished');
  }
  const run = ownRecordValue(state.runs, progress.run_id as string);
  if (run === undefined || run.objective_id !== progress.objective_id) {
    throw new Error('turn progress references invalid Objective/Run');
  }
  const finishedTurn = ownRecordValue(state.finished_turns_by_turn_id, progress.turn_id as string);
  if (finishedTurn === undefined || finishedTurn.objective_id !== progress.objective_id
      || finishedTurn.run_id !== progress.run_id) {
    throw new Error('turn progress requires the matching durable turn.finished outcome');
  }
  const evidence = progress.evidence_ids.map((id: unknown) => {
    assertNonEmpty(id, 'turn progress evidence_id');
    const item = ownRecordValue(state.progress_evidence_by_id, id);
    if (item === undefined || item.objective_id !== progress.objective_id
        || item.run_id !== progress.run_id) {
      throw new Error('turn progress references invalid authoritative evidence');
    }
    return item;
  });
  const seen = new Set(state.progress_novelty_keys_by_objective_id[progress.objective_id as string] ?? []);
  const novel = [...new Set(evidence.map(progressEvidenceNoveltyKey).filter((key) => !seen.has(key)))].sort();
  const priorStreak = state.no_progress_streak_by_run_id[progress.run_id as string] ?? 0;
  const streak = novel.length > 0 ? 0 : Math.min(2, priorStreak + 1);
  const stopReason = streak >= 2 ? 'no_progress' : null;
  if (!sameValue(progress.novel_evidence_keys, novel)
      || progress.novel_evidence_count !== novel.length
      || progress.no_progress_streak !== streak
      || progress.stop_reason !== stopReason) {
    throw new Error('turn progress does not match authoritative evidence projection');
  }
  const record = progress as unknown as TurnProgressRecordV1;
  return {
    ...state,
    ...applyCursor(state, event),
    turn_progress_by_turn_id: { ...state.turn_progress_by_turn_id, [record.turn_id]: record },
    progress_novelty_keys_by_objective_id: {
      ...state.progress_novelty_keys_by_objective_id,
      [record.objective_id]: [...seen, ...novel].sort(),
    },
    no_progress_streak_by_run_id: {
      ...state.no_progress_streak_by_run_id,
      [record.run_id]: streak,
    },
    no_progress_threshold_seq_by_run_id: {
      ...state.no_progress_threshold_seq_by_run_id,
      ...(streak >= 2 && state.no_progress_threshold_seq_by_run_id[record.run_id] === undefined
        ? { [record.run_id]: event.seq }
        : {}),
    },
  };
}

function reduceTurnFinished(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as unknown;
  assertStrictKeys(payload, ['type', 'turn'], [], 'turn.finished payload');
  const turn = payload.turn;
  assertStrictKeys(turn, [
    'version', 'objective_id', 'run_id', 'turn_id', 'outcome',
    'authority_fingerprint_sha256', 'journal_seq',
  ], [], 'turn.finished record');
  if (turn.version !== 1 || turn.outcome !== 'finished' || turn.journal_seq !== event.seq) {
    throw new Error('turn.finished version/outcome/cursor mismatch');
  }
  for (const field of ['objective_id', 'run_id', 'turn_id']) assertNonEmpty(turn[field], `turn.${field}`);
  if (!/^[a-f0-9]{64}$/.test(turn.authority_fingerprint_sha256 as string)) {
    throw new Error('turn.finished authority fingerprint must be lowercase SHA-256');
  }
  const run = ownRecordValue(state.runs, turn.run_id as string);
  if (run === undefined || run.objective_id !== turn.objective_id) {
    throw new Error('turn.finished references invalid Objective/Run');
  }
  assertNewId(state.finished_turns_by_turn_id, turn.turn_id as string, 'turn_id');
  if (event.aggregate_id !== turn.objective_id || event.causation_id !== turn.turn_id) {
    throw new Error('turn.finished envelope binding mismatch');
  }
  return {
    ...state,
    ...applyCursor(state, event),
    finished_turns_by_turn_id: {
      ...state.finished_turns_by_turn_id,
      [turn.turn_id as string]: turn as unknown as TurnFinishedRecordV1,
    },
  };
}

function reduceCompletionBlockersProjected(
  state: ExecutionState,
  event: ExecutionEventEnvelopeV1,
): ExecutionState {
  const payload = event.payload as unknown;
  assertStrictKeys(payload, ['type', 'blockers'], [], 'completion.blockers_projected payload');
  const blockers = payload.blockers;
  assertStrictKeys(blockers, [
    'version', 'objective_id', 'pending_ids', 'uncertain_ids', 'approval_required_ids',
    'base_journal_seq', 'base_journal_hash', 'authority_fingerprint_sha256', 'journal_seq',
  ], [], 'completion blockers projection');
  if (blockers.version !== 1 || blockers.journal_seq !== event.seq) {
    throw new Error('completion blockers version/cursor mismatch');
  }
  assertNonEmpty(blockers.objective_id, 'blockers.objective_id');
  assertNonEmpty(blockers.base_journal_hash, 'blockers.base_journal_hash');
  if (blockers.base_journal_seq !== state.seq || blockers.base_journal_hash !== state.hash) {
    throw new Error('completion blockers base cursor does not match Journal');
  }
  if (ownRecordValue(state.objectives, blockers.objective_id as string) === undefined) {
    throw new Error('completion blockers references unknown Objective');
  }
  for (const field of ['pending_ids', 'uncertain_ids', 'approval_required_ids'] as const) {
    assertStrictStringArray(blockers[field], `blockers.${field}`);
  }
  if (!/^[a-f0-9]{64}$/.test(blockers.authority_fingerprint_sha256 as string)) {
    throw new Error('completion blockers authority fingerprint must be lowercase SHA-256');
  }
  if (event.aggregate_id !== blockers.objective_id) {
    throw new Error('completion blockers aggregate mismatch');
  }
  const committed: CommittedCompletionBlockerProjectionV1 = {
    ...(blockers as unknown as CompletionBlockerProjectionEventV1),
    journal_hash: event.hash,
  };
  return {
    ...state,
    ...applyCursor(state, event),
    completion_blockers_by_objective_id: {
      ...state.completion_blockers_by_objective_id,
      [committed.objective_id]: committed,
    },
  };
}

function assertStrictStringArray(value: unknown, field: string): asserts value is string[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
      || Object.getOwnPropertySymbols(value).length > 0 || Object.keys(value).length !== value.length) {
    throw new Error(`${field} must be an exact dense array`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  value.forEach((item, index) => {
    const descriptor = descriptors[String(index)];
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) {
      throw new Error(`${field}[${index}] must be an enumerable data property`);
    }
    assertNonEmpty(item, `${field}[${index}]`);
  });
  if (new Set(value).size !== value.length) throw new Error(`${field} must be unique`);
}

function assertSha256(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${field} must be lowercase SHA-256`);
  }
}

export function reduceExecutionEvent(
  state: ExecutionState,
  input: unknown,
): ExecutionState {
  const event = validateEnvelope(state, input);
  const payloadType = (event.payload as { type: string }).type;
  let nextState: ExecutionState;
  switch (payloadType) {
    case 'objective.admitted':
      nextState = reduceObjectiveAdmitted(state, event);
      break;
    case 'trigger.accepted':
      nextState = reduceTriggerAccepted(state, event);
      break;
    case 'run.started':
      nextState = reduceRunStarted(state, event);
      break;
    case 'run.terminal':
      nextState = reduceRunTerminal(state, event);
      break;
    case 'objective.terminal':
      nextState = reduceObjectiveTerminal(state, event);
      break;
    case 'command.receipt_committed':
      nextState = reduceCommandReceiptCommitted(state, event);
      break;
    case 'observation.receipt_committed':
      nextState = reduceObservationReceiptCommitted(state, event);
      break;
    case 'completion.evidence_attested':
      nextState = reduceCompletionEvidenceAttested(state, event);
      break;
    case 'progress.evidence_attested':
      nextState = reduceProgressEvidenceAttested(state, event);
      break;
    case 'turn.progress_finished':
      nextState = reduceTurnProgressFinished(state, event);
      break;
    case 'turn.finished':
      nextState = reduceTurnFinished(state, event);
      break;
    case 'completion.blockers_projected':
      nextState = reduceCompletionBlockersProjected(state, event);
      break;
    case 'turn.started':
      nextState = reduceKernelTurnStarted(state, event);
      break;
    case 'turn.context_committed':
      nextState = reduceKernelContext(state, event);
      break;
    case 'turn.outcome_committed':
      nextState = reduceKernelOutcome(state, event);
      break;
    case 'command.prepared':
    case 'command.authorized':
    case 'command.dispatched':
    case 'command.uncertain':
    case 'command.skipped':
    case 'command.recovery_dispatched':
    case 'command.reconcile_started':
    case 'command.recovery_uncertain':
      nextState = reduceKernelCall(state, event);
      break;
    case 'approval.requested':
    case 'approval.resolved':
      nextState = reduceKernelApproval(state, event);
      break;
    case 'kernel.control_committed':
      nextState = reduceKernelControl(state, event);
      break;
    case 'delivery.prepared':
    case 'delivery.authorized':
    case 'delivery.dispatched':
    case 'delivery.reconcile_started':
    case 'delivery.uncertain':
    case 'delivery.receipt_committed':
      nextState = reduceKernelDelivery(state, event);
      break;
    default:
      throw new Error(`unsupported execution event type ${payloadType}`);
  }
  return immutableClone(nextState);
}
