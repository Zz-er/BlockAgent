import type { ManagedCommandDeclaration } from '@block-agent/core/app/types.js';
import type {
  AuthorizationGrant,
  AuthorizationOutcome,
  CommandReceiptCommitRequestV1,
  CommandReceiptCommitReceiptV1,
  ExecutionPort,
  GenerateTurnInput,
  InvocationEnvelopeV1,
  InvocationOutcome,
  ObservationCommitRequestV1,
  ObservationCommitReceiptV1,
  ObjectiveAdmissionV1,
  ProposedCall,
  ProposedTurn,
  ReconciliationOutcome,
} from '@block-agent/core/runtime/execution_contract.js';
import { CompletionGate } from '../src/completion.js';
import { ExecutionJournal, type ExecutionJournalOptions } from '../src/journal.js';
import {
  createKernelExecutionAuthority,
  issueKernelBlockerProjectionHandle,
  issueKernelCommandHandle,
  issueKernelControlHandle,
  issueKernelDeliveryHandle,
  issueKernelOutcomeHandle,
  issueKernelProgressFinalizerHandle,
  issueKernelRecoveryHandle,
  issueKernelTerminalHandle,
  issueKernelTurnFinishHandle,
} from '../src/kernel_authority.js';
import { DurableObservationCommitter } from '../src/observation.js';
import { createObservationAppendAuthority } from '../src/observation_authority.js';
import type { EvidenceAttestationAuthority } from '../src/evidence_authority.js';
import { ProgressTracker } from '../src/progress.js';

export const ADMISSION: ObjectiveAdmissionV1 = {
  version: 1,
  delivery_dedupe_key: 'delivery-1',
  canonical_subject: {
    authority: 'organization-node', organization_id: 'org-1',
    object_type: 'task', object_id: 'task-1',
  },
  source_revision: 1,
  completion_contract: { version: 1, mode: 'task', requirements: [] },
};

export const READ: ManagedCommandDeclaration = {
  effect: 'read', idempotency: 'intrinsic', reconciliation: 'none',
};

export const EXTERNAL: ManagedCommandDeclaration = {
  effect: 'external', idempotency: 'keyed', reconciliation: 'status_lookup',
};

export function ids(prefix = ''): (kind?: string) => string {
  let next = 0;
  return (kind = 'id') => `${prefix}${kind}-${++next}`;
}

export async function fixture(
  declaration: ManagedCommandDeclaration = READ,
  options: Pick<ExecutionJournalOptions, 'persist_event'> & {
    readonly admission?: ObjectiveAdmissionV1;
    readonly evidence_authority?: EvidenceAttestationAuthority;
  } = {},
) {
  const next = ids();
  const observation = createObservationAppendAuthority({
    managed_declarations: { 'effects.work': declaration },
  });
  const kernel = createKernelExecutionAuthority({
    authority_id: 'kernel', authority_version: 1, semantics_sha256: '8'.repeat(64),
  });
  const journal = new ExecutionJournal({
    journal_id: 'journal-1', create_id: (kind) => next(kind),
    hash_event: (event) => `hash-${event.seq}`,
    observation_authority: observation, kernel_authority: kernel,
    ...(options.persist_event === undefined ? {} : { persist_event: options.persist_event }),
    ...(options.evidence_authority === undefined ? {} : { evidence_authority: options.evidence_authority }),
  });
  const admitted = await journal.admit(options.admission ?? ADMISSION);
  const committer = new DurableObservationCommitter({
    journal,
    authority: observation,
    create_event_id: () => next('receipt'),
  });
  return {
    journal, committer, admission_id: admitted.admission_id, kernel_authority: kernel,
    outcome: issueKernelOutcomeHandle(kernel),
    command: issueKernelCommandHandle(kernel),
    control: issueKernelControlHandle(kernel),
    recovery: issueKernelRecoveryHandle(kernel),
    terminal: issueKernelTerminalHandle(kernel),
    delivery: issueKernelDeliveryHandle(kernel),
    turn: issueKernelTurnFinishHandle(kernel),
    blocker: issueKernelBlockerProjectionHandle(kernel),
    progress: new ProgressTracker({
      journal, finalizer: issueKernelProgressFinalizerHandle(kernel),
      create_event_id: () => next('progress'),
    }),
    gate: new CompletionGate(journal),
    next,
  };
}

export class ScriptedPort implements ExecutionPort {
  readonly calls: string[] = [];
  readonly generation_inputs: GenerateTurnInput[] = [];
  readonly generated: ProposedTurn[];
  readonly declaration: ManagedCommandDeclaration;
  readonly committer: DurableObservationCommitter;
  authorization: AuthorizationOutcome = {
    kind: 'allowed',
    grant: { call_id: 'call-1', policy_epoch: 'policy-1', deadline_at: '2026-07-14T00:01:00.000Z', token: 'grant-1' },
  };
  invocation: InvocationOutcome = {
    kind: 'receipt', receipt: { kind: 'succeeded', call_id: 'call-1', result: { ok: true } },
  };
  reconciliation: ReconciliationOutcome = { kind: 'pending', safe_to_retry: false };
  generation_gate?: Promise<void>;
  on_generation_started?: () => void;

  constructor(options: {
    generated: ProposedTurn[];
    declaration: ManagedCommandDeclaration;
    committer: DurableObservationCommitter;
  }) {
    this.generated = [...options.generated];
    this.declaration = options.declaration;
    this.committer = options.committer;
  }

  async generate_turn(input: GenerateTurnInput): Promise<ProposedTurn> {
    this.generation_inputs.push(input);
    this.calls.push(`generate:${input.turn_id}`);
    await input.commit_context?.({
      version: 1, run_id: input.run_id, turn_id: input.turn_id,
      content_sha256: 'a'.repeat(64), content_bytes: 10,
      projection_sha256: 'b'.repeat(64), storage: 'deferred_blob_v1',
    });
    this.on_generation_started?.();
    await this.generation_gate;
    const generated = this.generated.shift();
    if (generated === undefined) throw new Error('no scripted turn');
    return { ...generated, turn_id: input.turn_id } as ProposedTurn;
  }

  async describe_command(call: ProposedCall): Promise<ManagedCommandDeclaration> {
    this.calls.push(`describe:${call.id}`);
    return this.declaration;
  }

  async authorize_command(call: ProposedCall, _envelope: InvocationEnvelopeV1): Promise<AuthorizationOutcome> {
    this.calls.push(`authorize:${call.id}`);
    return this.authorization.kind === 'allowed'
      ? { ...this.authorization, grant: { ...this.authorization.grant, call_id: call.id } }
      : this.authorization;
  }

  async execute_command(call: ProposedCall, _envelope: InvocationEnvelopeV1, _grant: AuthorizationGrant): Promise<InvocationOutcome> {
    this.calls.push(`execute:${call.id}`);
    return this.invocation.kind === 'receipt'
      ? { kind: 'receipt', receipt: { ...this.invocation.receipt, call_id: call.id } }
      : this.invocation;
  }

  async reconcile_command(call: ProposedCall, _envelope: InvocationEnvelopeV1): Promise<ReconciliationOutcome> {
    this.calls.push(`reconcile:${call.id}`);
    return this.reconciliation.kind === 'receipt'
      ? { kind: 'receipt', receipt: { ...this.reconciliation.receipt, call_id: call.id } }
      : this.reconciliation;
  }

  async commit_command_receipt(request: CommandReceiptCommitRequestV1): Promise<CommandReceiptCommitReceiptV1> {
    this.calls.push(`receipt:${request.envelope.call_id}`);
    return this.committer.commit_command_receipt(request);
  }

  async commit_observation(request: ObservationCommitRequestV1): Promise<ObservationCommitReceiptV1> {
    this.calls.push(`observation:${request.call_id}`);
    return this.committer.commit_observation(request);
  }
}

export function call(id = 'call-1'): ProposedCall {
  return { id, name: 'effects.work', args: { value: id } };
}

export const TELEMETRY = {
  snapshot_hash: 'snapshot', segment_hashes: {}, per_tier_bytes: {},
};
