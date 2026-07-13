import type { CacheTier, WakeResult } from '../core/types.js';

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
}

export interface ObjectiveAdmissionReceipt {
  admission_id: string;
}

export interface ObjectiveAdmissionPort {
  admit(admission: ObjectiveAdmissionV1): Promise<ObjectiveAdmissionReceipt>;
}

export interface GenerateTurnInput {
  admission_id: string;
  turn_id: string;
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

export interface LegacyDisallowedTextViolation {
  kind: 'legacy_disallowed_text';
  text: string;
}

export type ProposedTurn =
  | { kind: 'idle'; turn_id: string; telemetry: TurnTelemetry }
  | {
      kind: 'calls';
      turn_id: string;
      calls: readonly ProposedCall[];
      telemetry: TurnTelemetry;
      protocol_violation?: LegacyDisallowedTextViolation;
    }
  | { kind: 'final_candidate'; turn_id: string; text: string; telemetry: TurnTelemetry }
  | { kind: 'send_failed'; turn_id: string; error: string; telemetry: TurnTelemetry };

export interface InvocationEnvelopeV1 {
  version: 1;
  objective_id: string;
  run_id: string;
  turn_id: string;
  call_id: string;
  attempt: number;
  idempotency_key: string;
  deadline_at: string;
  fence_token: string;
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
  | { kind: 'succeeded'; call_id: string; result: unknown }
  | { kind: 'rejected'; call_id: string; error: string };

export type InvocationOutcome =
  | { kind: 'receipt'; receipt: CommandReceipt }
  | { kind: 'uncertain'; reason: string; safe_to_retry: false };

export type ReconciliationOutcome =
  | { kind: 'receipt'; receipt: CommandReceipt }
  | { kind: 'pending'; safe_to_retry: false }
  | { kind: 'unknown'; reason: string; safe_to_retry: false }
  | { kind: 'not_found'; safe_to_retry: false };

export interface ObservationCommitReceipt {
  call_id: string;
  committed: true;
}

export interface ExecutionPort {
  generate_turn(input: GenerateTurnInput): Promise<ProposedTurn>;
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
  commit_observation(receipt: CommandReceipt): Promise<ObservationCommitReceipt>;
}

export type ExecutionResult = WakeResult;

export interface ExecutionDriver {
  execute_admission(admission_id: string, port: ExecutionPort): Promise<ExecutionResult>;
}
