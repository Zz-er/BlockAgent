import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import process from 'node:process';

import type { ManagedCommandDeclaration } from '@block-agent/core/app/types.js';
import type {
  AuthorizationOutcome, BoundDeliveryHandle, CommandReceiptCommitRequestV1,
  DeliveryBindingResolver, DeliveryInvocationOutcomeV1, DeliveryReconciliationOutcomeV1,
  ExecutionPort, GenerateTurnInput, InvocationEnvelopeV1, InvocationOutcome, ObjectiveAdmissionV1,
  ObservationCommitRequestV1, ProposedCall, ProposedTurn, ReconciliationOutcome,
} from '@block-agent/core/runtime/execution_contract.js';

import { CompletionEvidenceAttestor, CompletionGate } from '../src/completion.js';
import {
  createEvidenceAttestationAuthority, issueEvidenceVerifierHandle,
} from '../src/evidence_authority.js';
import { DeliveryEvidenceAttestor, createDeliveryEvidenceVerifierPolicy } from '../src/final_delivery.js';
import { JsonlExecutionJournal, createNodeJournalIo, type JournalIo } from '../src/jsonl_journal.js';
import { ExecutionKernel, type KernelFaultPoint } from '../src/kernel.js';
import {
  createKernelExecutionAuthority, issueKernelBlockerProjectionHandle, issueKernelCommandHandle,
  issueKernelControlHandle, issueKernelOutcomeHandle, issueKernelProgressFinalizerHandle,
  issueKernelDeliveryHandle, issueKernelRecoveryHandle, issueKernelTerminalHandle, issueKernelTurnFinishHandle,
} from '../src/kernel_authority.js';
import { DurableObservationCommitter } from '../src/observation.js';
import { createObservationAppendAuthority } from '../src/observation_authority.js';
import { ProgressTracker } from '../src/progress.js';

const [root, command, scenario] = process.argv.slice(2);
if (root === undefined || command === undefined || scenario === undefined) {
  throw new Error('root, command, and scenario are required');
}
const marker = `${root}/effects.log`;
const EXTERNAL: ManagedCommandDeclaration = {
  effect: 'external', idempotency: 'keyed', reconciliation: 'status_lookup',
};
const DELIVERY_POLICY: ManagedCommandDeclaration = {
  effect: 'read', idempotency: 'intrinsic', reconciliation: 'none',
};
const taskAdmission: ObjectiveAdmissionV1 = {
  version: 1, delivery_dedupe_key: 'kernel-child-delivery',
  canonical_subject: { authority: 'test', object_type: 'task', object_id: 'kernel-child' },
  source_revision: 1, completion_contract: { version: 1, mode: 'task', requirements: [] },
};
const deliveryScenario = scenario.startsWith('delivery-');
const deliverySubject = {
  authority: 'im-service', organization_id: 'org-child', object_type: 'conversation', object_id: 'conv-child',
} as const;
const admission: ObjectiveAdmissionV1 = deliveryScenario ? {
  version: 1, delivery_dedupe_key: 'kernel-child-reply', canonical_subject: deliverySubject,
  source_revision: 1, delivery_binding_ref: 'binding-child', completion_contract: {
    version: 1, mode: 'reply', delivery_binding_ref: 'binding-child', requirements: [{
      requirement_id: 'reply-delivered', kind: 'delivery_receipt', subject: deliverySubject,
      minimum_source_revision: 1, trusted_issuers: ['im-delivery'], expected_state: 'sent',
    }],
  },
} : taskAdmission;
const hold = () => new Promise<void>(() => { setInterval(() => undefined, 1_000); });
const lines = () => {
  try { return readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; }
};

function ioWithTerminalBarrier(): JournalIo {
  const base = createNodeJournalIo();
  return {
    ...base,
    syncDirectory: async (path) => {
      try { await base.syncDirectory(path); } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EINVAL')) throw error;
      }
    },
    openFile: async (path, flags) => {
      const file = await base.openFile(path, flags);
      if (!path.endsWith('journal.jsonl') || command !== 'run' || scenario !== 'terminal-half') return file;
      let lastWrite = '';
      return {
        ...file,
        write: async (buffer, offset, length, position) => {
          lastWrite = Buffer.from(buffer).subarray(offset, offset + length).toString('utf8');
          return file.write(buffer, offset, length, position);
        },
        datasync: async () => {
          await file.datasync();
          if (lastWrite.includes('"type":"run.terminal"')) {
            process.send?.({ phase: 'terminal-run-synced' });
            await hold();
          }
        },
      };
    },
  };
}

const observation = createObservationAppendAuthority({ managed_declarations: { 'effects.work': EXTERNAL } });
const evidence = createEvidenceAttestationAuthority({
  authority_id: 'kernel-child-evidence', authority_version: 1, semantics_sha256: '9'.repeat(64),
  accepted_history: [], verifiers: { 'im-delivery': createDeliveryEvidenceVerifierPolicy() },
});
const authority = createKernelExecutionAuthority({
  authority_id: 'kernel-child', authority_version: 1, semantics_sha256: '8'.repeat(64),
});
const journal = await JsonlExecutionJournal.open(root, {
  journal_id: 'kernel-child-journal', io: ioWithTerminalBarrier(), observation_authority: observation,
  evidence_authority: evidence, kernel_authority: authority, create_id: (kind) => `${kind}-${randomUUID()}`,
});
const admitted = Object.values(journal.state.triggers)[0] === undefined
  ? await journal.admit(admission)
  : { admission_id: Object.values(journal.state.triggers)[0]!.trigger_id };
const committer = new DurableObservationCommitter({
  journal, authority: observation, create_event_id: () => `receipt-${randomUUID()}`,
});

class ChildPort implements ExecutionPort {
  readonly calls: string[] = [];
  async generate_turn(input: GenerateTurnInput): Promise<ProposedTurn> {
    this.calls.push('generate'); appendFileSync(marker, 'generate\n');
    await input.commit_context?.({
      version: 1, run_id: input.run_id, turn_id: input.turn_id,
      content_sha256: 'a'.repeat(64), content_bytes: 1,
      projection_sha256: 'b'.repeat(64), storage: 'deferred_blob_v1',
    });
    if (deliveryScenario) {
      return {
        kind: 'final_candidate', turn_id: input.turn_id, text: 'durable child reply',
        telemetry: { snapshot_hash: 's', segment_hashes: {}, per_tier_bytes: {} },
      };
    }
    if (scenario === 'generation-outcome' || command === 'recover') {
      return { kind: 'idle', turn_id: input.turn_id, telemetry: { snapshot_hash: 's', segment_hashes: {}, per_tier_bytes: {} } };
    }
    if (scenario === 'terminal-half') {
      return { kind: 'calls', turn_id: input.turn_id,
        calls: [{ id: 'call-1', name: 'effects.work', args: { value: 1 } }],
        telemetry: { snapshot_hash: 's', segment_hashes: {}, per_tier_bytes: {} } };
    }
    const callCount = scenario!.startsWith('cursor-') ? 2 : 1;
    return {
      kind: 'calls', turn_id: input.turn_id,
      calls: Array.from({ length: callCount }, (_, index) => ({
        id: `call-${index + 1}`, name: 'effects.work', args: { value: index + 1 },
      })),
      telemetry: { snapshot_hash: 's', segment_hashes: {}, per_tier_bytes: {} },
    };
  }
  async describe_command(call: ProposedCall): Promise<ManagedCommandDeclaration> {
    return call.name === 'im_proxy.reply_current_trigger' ? DELIVERY_POLICY : EXTERNAL;
  }
  async authorize_command(call: ProposedCall, envelope: InvocationEnvelopeV1): Promise<AuthorizationOutcome> {
    if (scenario === 'terminal-half') return { kind: 'approval_required', approval_id: 'approval-terminal-half' };
    return { kind: 'allowed', grant: { call_id: call.id, policy_epoch: 'policy-1', deadline_at: envelope.deadline_at, token: 'grant' } };
  }
  async execute_command(call: ProposedCall): Promise<InvocationOutcome> {
    this.calls.push(`execute:${call.id}`); appendFileSync(marker, `execute:${call.id}\n`);
    return { kind: 'receipt', receipt: { kind: 'succeeded', call_id: call.id, result: { ok: true } } };
  }
  async reconcile_command(call: ProposedCall): Promise<ReconciliationOutcome> {
    this.calls.push(`reconcile:${call.id}`); appendFileSync(marker, `reconcile:${call.id}\n`);
    return lines().includes(`execute:${call.id}`)
      ? { kind: 'receipt', receipt: { kind: 'succeeded', call_id: call.id, result: { reconciled: true } } }
      : { kind: 'receipt', receipt: { kind: 'rejected', call_id: call.id, error: 'not applied' } };
  }
  commit_command_receipt(request: CommandReceiptCommitRequestV1) { return committer.commit_command_receipt(request); }
  commit_observation(request: ObservationCommitRequestV1) { return committer.commit_observation(request); }
}

class ChildDeliveryHandle implements BoundDeliveryHandle {
  readonly binding_ref = 'binding-child';
  request_digest(text: string): string {
    return createHash('sha256').update(`${this.binding_ref}\0${text}`).digest('hex');
  }
  async deliver(text: string, envelope: InvocationEnvelopeV1): Promise<DeliveryInvocationOutcomeV1> {
    appendFileSync(marker, 'deliver\n');
    return {
      kind: 'receipt', receipt: { message_id: 'message-child', seq: 1 }, binding_ref: this.binding_ref,
      request_sha256: this.request_digest(text), idempotency_key: envelope.idempotency_key,
    };
  }
  async reconcile(envelope: InvocationEnvelopeV1): Promise<DeliveryReconciliationOutcomeV1> {
    appendFileSync(marker, 'delivery-reconcile\n');
    if (!lines().includes('deliver')) return { kind: 'pending' };
    return {
      kind: 'receipt', receipt: { message_id: 'message-child', seq: 1 }, binding_ref: this.binding_ref,
      request_sha256: this.request_digest('durable child reply'), idempotency_key: envelope.idempotency_key,
    };
  }
}

const barrierByScenario: Record<string, { point: KernelFaultPoint; occurrence?: number }> = {
  'generation-outcome': { point: 'after_provider_outcome_before_sync' },
  'outcome-durable': { point: 'after_journal_sync:turn.outcome_committed' },
  'generation-timeout': { point: 'after_timeout_deadline_sync:generate' },
  'epoch-pre-send': { point: 'before_command_send' },
  'external-send': { point: 'after_command_send' },
  receipt: { point: 'after_receipt_sync' },
  observation: { point: 'after_observation_sync' },
  'cursor-prepared-2': { point: 'after_journal_sync:command.prepared', occurrence: 2 },
  'cursor-authorized-1': { point: 'after_journal_sync:command.authorized' },
  'cursor-dispatched-1': { point: 'after_journal_sync:command.dispatched' },
  'cursor-external-1': { point: 'after_external_commit' },
  'cursor-receipt-1': { point: 'after_receipt_sync' },
  'cursor-observation-1': { point: 'after_observation_sync' },
  'delivery-prepared': { point: 'after_journal_sync:delivery.prepared' },
  'delivery-dispatched': { point: 'after_journal_sync:delivery.dispatched' },
  'delivery-external': { point: 'after_external_commit' },
  'delivery-receipt': { point: 'after_journal_sync:delivery.receipt_committed' },
  'delivery-evidence': { point: 'after_delivery_evidence_sync' },
};
const port = new ChildPort();
const deliveryHandle = new ChildDeliveryHandle();
const deliveryResolver: DeliveryBindingResolver = {
  resolve: async (bindingRef) => bindingRef === deliveryHandle.binding_ref ? deliveryHandle : null,
};
const deliveryEvidence = new DeliveryEvidenceAttestor({
  journal,
  attestor: new CompletionEvidenceAttestor({
    journal, verifier: issueEvidenceVerifierHandle(evidence, 'im-delivery'),
    create_event_id: () => `delivery-evidence-${randomUUID()}`,
  }),
});
const barrier = barrierByScenario[scenario];
let barrierOccurrences = 0;
const kernel = new ExecutionKernel({
  journal, outcome_handle: issueKernelOutcomeHandle(authority),
  command_handle: issueKernelCommandHandle(authority), control_handle: issueKernelControlHandle(authority),
  recovery_handle: issueKernelRecoveryHandle(authority), terminal_handle: issueKernelTerminalHandle(authority),
  turn_handle: issueKernelTurnFinishHandle(authority), blocker_handle: issueKernelBlockerProjectionHandle(authority),
  progress_tracker: new ProgressTracker({
    journal, finalizer: issueKernelProgressFinalizerHandle(authority),
    create_event_id: () => `progress-${randomUUID()}`,
  }),
  completion_gate: new CompletionGate(journal), create_id: (kind) => `${kind}-${randomUUID()}`,
  ...(deliveryScenario ? {
    delivery_handle: issueKernelDeliveryHandle(authority),
    delivery_resolver: deliveryResolver,
    delivery_evidence_attestor: deliveryEvidence,
  } : {}),
  now: () => '2026-07-14T00:00:00.000Z', limits: { max_turns: 1, max_commands: 2, deadline_ms: 60_000 },
  ...(command !== 'run' || barrier === undefined ? {} : {
    fault_hook: async (point: KernelFaultPoint) => {
      if (point !== barrier.point || ++barrierOccurrences !== (barrier.occurrence ?? 1)) return;
      process.send?.({ phase: point });
      await hold();
    },
  }),
  ...(command === 'run' && scenario === 'generation-timeout' ? {
    run_with_timeout: async <T>(operation: string, _timeoutMs: number, task: () => Promise<T>, timeoutError: () => Error) => {
      if (operation === 'generate') throw timeoutError();
      return task();
    },
  } : {}),
});

if (command === 'run') {
  await kernel.execute_admission(admitted.admission_id, port);
  if (scenario === 'terminal-half') {
    const runId = Object.values(journal.state.runs)[0]!.run_id;
    await kernel.cancel({ version: 1, run_id: runId, request_id: 'cancel-child', reason: 'child terminal test' });
  }
  throw new Error('child crash barrier unexpectedly completed');
}

let result;
try { result = await kernel.execute_admission(admitted.admission_id, port); } catch (error) {
  result = { error: (error as Error).message };
}
const run = Object.values(journal.state.runs)[0];
if (run !== undefined && Object.values(journal.state.kernel_calls_by_call_id).some(
  (record) => record.run_id === run.run_id && ['dispatched', 'uncertain'].includes(record.state),
)
    && !['completed', 'failed', 'blocked', 'cancelled'].includes(run.state)) {
  await kernel.reconcile({ version: 1, run_id: run.run_id, request_id: `reconcile-${scenario}` }, port);
  result = await kernel.execute_admission(admitted.admission_id, port);
}
const currentRun = Object.values(journal.state.runs)[0];
process.send?.({
  phase: 'recovered', result, calls: port.calls, markers: lines(),
  event_types: journal.events.map((event) => event.payload.type),
  event_summaries: journal.events.map((event) => {
    const payload = event.payload as unknown as Record<string, unknown>;
    const call = payload.call as { call_id?: string } | undefined;
    const receipt = payload.receipt as { call_id?: string; envelope?: { call_id?: string } } | undefined;
    const callId = call?.call_id ?? receipt?.call_id ?? receipt?.envelope?.call_id;
    return `${String(payload.type)}${callId === undefined ? '' : `:${callId}`}`;
  }),
  run_state: currentRun?.state, run_stop_reason: currentRun?.stop_reason,
  objective_state: Object.values(journal.state.objectives)[0]?.state,
});
await journal.close();
