import type { CacheTier, WakeResult } from '../core/types.js';
import type { ManagedCommandDeclaration } from '../app/types.js';

export interface ObjectiveSubjectV1 {
  authority: string;
  organization_id?: string;
  object_type: string;
  object_id: string;
}

export interface CompletionRequirementV1 {
  requirement_id: string;
  kind: 'delivery_receipt' | 'task_terminal' | 'verification_receipt';
  subject: ObjectiveSubjectV1;
  minimum_source_revision: number;
  trusted_issuers: readonly string[];
  expected_state?: string;
}

export interface CompletionContractV1 {
  version: 1;
  mode: 'reply' | 'task';
  requirements: readonly CompletionRequirementV1[];
  delivery_binding_ref?: string;
}

export interface ObjectiveAdmissionV1 {
  version: 1;
  delivery_dedupe_key: string;
  canonical_subject: ObjectiveSubjectV1;
  source_revision: number;
  completion_contract: CompletionContractV1;
  delivery_binding_ref?: string;
  /** A higher-revision control admission that terminates the canonical Objective. */
  termination_intent?: 'cancel';
}

export interface ObjectiveAdmissionReceipt {
  admission_id: string;
}

export interface ObjectiveAdmissionPort {
  admit(admission: ObjectiveAdmissionV1): Promise<ObjectiveAdmissionReceipt>;
}

export interface GenerateTurnInput {
  admission_id: string;
  run_id: string;
  turn_id: string;
  commit_context?: (context: GenerationContextCommitV1) => Promise<void>;
}

export interface GenerationContextCommitV1 {
  readonly version: 1;
  readonly run_id: string;
  readonly turn_id: string;
  readonly content_sha256: string;
  readonly content_bytes: number;
  readonly projection_sha256: string;
  readonly storage: 'deferred_blob_v1';
}

/** Narrow durable context sink supplied by composition; it never exposes a blob read API. */
export interface ContextBlobWriter {
  put(input: Uint8Array): Promise<{ readonly sha256: string; readonly length: number }>;
}

export interface ProposedCall {
  id: string;
  name: string;
  args: unknown;
}

export interface TurnTelemetry {
  snapshot_hash: string;
  segment_hashes: Partial<Record<CacheTier, string>>;
  per_tier_bytes: Partial<Record<CacheTier, number>>;
  usage?: { input_tokens?: number; output_tokens?: number };
}

export type ProposedTurn =
  | { kind: 'idle'; turn_id: string; telemetry: TurnTelemetry }
  | {
      kind: 'calls';
      turn_id: string;
      calls: readonly ProposedCall[];
      telemetry: TurnTelemetry;
    }
  | { kind: 'final_candidate'; turn_id: string; text: string; telemetry: TurnTelemetry }
  | { kind: 'send_failed'; turn_id: string; error: string; telemetry: TurnTelemetry };

export interface InvocationEnvelopeV1 {
  readonly version: 1;
  readonly objective_id: string;
  readonly run_id: string;
  readonly turn_id: string;
  readonly call_id: string;
  readonly attempt: number;
  readonly idempotency_key: string;
  readonly deadline_at: string;
  readonly fence_token: string;
}

export interface DeliveryReceiptV1 {
  readonly message_id: string;
  readonly seq: number;
}

export type DeliveryFailureCodeV1 =
  | 'authentication_failed' | 'permission_denied' | 'invalid_request' | 'remote_rejected'
  | 'body_too_large' | 'payload_integrity_failed' | 'migration_required'
  | 'dependency_timeout' | 'dependency_unavailable'
  | 'binding_mismatch' | 'digest_mismatch' | 'key_mismatch' | 'idempotency_conflict'
  | 'not_found' | 'network' | 'deadline_exceeded';

export interface DeliveryEchoV1 {
  readonly binding_ref: string;
  readonly request_sha256: string;
  readonly idempotency_key: string;
}

export type DeliveryInvocationOutcomeV1 =
  | ({ readonly kind: 'receipt'; readonly receipt: DeliveryReceiptV1 } & DeliveryEchoV1)
  | ({ readonly kind: 'pending' } & DeliveryEchoV1)
  | { readonly kind: 'failed'; readonly code: DeliveryFailureCodeV1 }
  | { readonly kind: 'uncertain'; readonly code: DeliveryFailureCodeV1 };

export type DeliveryReconciliationOutcomeV1 =
  | ({ readonly kind: 'receipt'; readonly receipt: DeliveryReceiptV1 } & DeliveryEchoV1)
  | { readonly kind: 'pending' }
  | { readonly kind: 'unknown'; readonly code: DeliveryFailureCodeV1 }
  | { readonly kind: 'conflict'; readonly code: DeliveryFailureCodeV1 };

/** Opaque, composition-bound delivery. Callers cannot supply or redirect its target. */
export interface BoundDeliveryHandle {
  readonly binding_ref: string;
  request_digest(text: string): string;
  deliver(text: string, envelope: InvocationEnvelopeV1): Promise<DeliveryInvocationOutcomeV1>;
  reconcile(envelope: InvocationEnvelopeV1): Promise<DeliveryReconciliationOutcomeV1>;
}

export interface DeliveryBindingResolver {
  resolve(binding_ref: string): Promise<BoundDeliveryHandle | null>;
}

export interface AuthorizationGrant {
  call_id: string;
  policy_epoch: string;
  deadline_at: string;
  token: string;
}

export type AuthorizationOutcome =
  | { kind: 'allowed'; grant: AuthorizationGrant }
  | { kind: 'approval_required'; approval_id: string }
  | { kind: 'denied'; reason: string };

export type CommandReceipt =
  | { readonly kind: 'succeeded'; readonly call_id: string; readonly result: unknown }
  | { readonly kind: 'rejected'; readonly call_id: string; readonly error: string };

export type InvocationOutcome =
  | { readonly kind: 'receipt'; readonly receipt: CommandReceipt }
  | { readonly kind: 'uncertain'; readonly reason: string; readonly safe_to_retry: false };

export type ReconciliationOutcome =
  | { readonly kind: 'receipt'; readonly receipt: CommandReceipt }
  | { readonly kind: 'pending'; readonly safe_to_retry: false }
  | { readonly kind: 'unknown'; readonly reason: string; readonly safe_to_retry: false };

export interface CommandReceiptCommitRequestV1 {
  readonly version: 1;
  readonly command: { readonly name: string; readonly args: unknown };
  readonly envelope: InvocationEnvelopeV1;
  readonly receipt: CommandReceipt;
}

export interface CommandReceiptCommitReceiptV1 {
  readonly version: 1;
  readonly objective_id: string;
  readonly run_id: string;
  readonly turn_id: string;
  readonly call_id: string;
  readonly command_receipt_event_id: string;
  readonly journal_seq: number;
  readonly committed: true;
}

export interface ObservationCommitRequestV1 {
  readonly version: 1;
  readonly call_id: string;
}

export interface ObservationCommitReceiptV1 {
  readonly version: 1;
  readonly objective_id: string;
  readonly run_id: string;
  readonly turn_id: string;
  readonly call_id: string;
  readonly observation_event_id: string;
  readonly journal_seq: number;
  readonly committed: true;
}

export interface GenerationContextProjectionV1 {
  readonly version: 1;
  readonly run_id: string;
  readonly serialized: string;
  readonly serialized_bytes: number;
  readonly sha256: string;
}

export interface ObservationCommitPort {
  commit_command_receipt(
    request: CommandReceiptCommitRequestV1,
  ): Promise<CommandReceiptCommitReceiptV1>;
  commit_observation(request: ObservationCommitRequestV1): Promise<ObservationCommitReceiptV1>;
  with_generation_projection<T>(
    run_id: string,
    consumer: (projection: GenerationContextProjectionV1) => Promise<T>,
  ): Promise<T>;
}

export interface ExecutionPort {
  generate_turn(input: GenerateTurnInput): Promise<ProposedTurn>;
  describe_command(call: ProposedCall): Promise<ManagedCommandDeclaration>;
  authorize_command(
    call: ProposedCall,
    envelope: InvocationEnvelopeV1,
  ): Promise<AuthorizationOutcome>;
  execute_command(
    call: ProposedCall,
    envelope: InvocationEnvelopeV1,
    grant: AuthorizationGrant,
  ): Promise<InvocationOutcome>;
  reconcile_command(
    call: ProposedCall,
    envelope: InvocationEnvelopeV1,
  ): Promise<ReconciliationOutcome>;
  commit_command_receipt(
    request: CommandReceiptCommitRequestV1,
  ): Promise<CommandReceiptCommitReceiptV1>;
  commit_observation(request: ObservationCommitRequestV1): Promise<ObservationCommitReceiptV1>;
}

export type ExecutionResult = WakeResult;

export interface ExecutionDriver {
  execute_admission(admission_id: string, port: ExecutionPort): Promise<ExecutionResult>;
}

/**
 * Composition-owned managed command authority. Core owns no external authority, policy
 * service, or reconciliation transport; a production launch supplies this narrow adapter.
 */
export interface ManagedExecutionAdapter {
  authorize(call: ProposedCall, envelope: InvocationEnvelopeV1): Promise<AuthorizationOutcome>;
  execute(
    call: ProposedCall,
    envelope: InvocationEnvelopeV1,
    grant: AuthorizationGrant,
  ): Promise<InvocationOutcome>;
  reconcile(call: ProposedCall, envelope: InvocationEnvelopeV1): Promise<ReconciliationOutcome>;
}
