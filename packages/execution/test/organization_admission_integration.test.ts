import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';
import {
  executeManagedCommand, reconcileManagedCommand, snapshotManagedCatalogEntry,
} from '@block-agent/core/app/managed.js';
import type { ManagedCommandDeclaration } from '@block-agent/core/app/types.js';
import type {
  AuthorizationOutcome, CommandReceiptCommitRequestV1, ExecutionPort, GenerateTurnInput,
  InvocationEnvelopeV1, InvocationOutcome, ObservationCommitRequestV1, ProposedCall, ProposedTurn,
  ReconciliationOutcome,
} from '@block-agent/core/runtime/execution_contract.js';
import {
  DurableOrganizationTaskAuthority, OrganizationAdmissionAdapter, OrganizationAdmissionComposition,
  OrganizationTaskAuthority, organizationTaskEvidencePolicy, organizationTaskPolicyCatalogEntry,
} from '@block-agent/app-organization_assistant/task_authority.js';
import { CompletionEvidenceAttestor, CompletionGate } from '../src/completion.js';
import { createEvidenceAttestationAuthority, issueEvidenceVerifierHandle, resolveVerifierSource } from '../src/evidence_authority.js';
import { ExecutionJournal } from '../src/journal.js';
import { createNodeJournalIo, JsonlExecutionJournal } from '../src/jsonl_journal.js';
import { ExecutionKernel } from '../src/kernel.js';
import {
  createKernelExecutionAuthority, issueKernelBlockerProjectionHandle, issueKernelCommandHandle,
  issueKernelControlHandle, issueKernelOutcomeHandle, issueKernelProgressFinalizerHandle,
  issueKernelRecoveryHandle, issueKernelTerminalHandle, issueKernelTurnFinishHandle,
} from '../src/kernel_authority.js';
import { DurableObservationCommitter } from '../src/observation.js';
import { createObservationAppendAuthority } from '../src/observation_authority.js';
import { ProgressTracker } from '../src/progress.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))));
const EXTERNAL: ManagedCommandDeclaration = { effect: 'external', idempotency: 'keyed', reconciliation: 'status_lookup' };
const evidenceKey = Buffer.alloc(32, 9);

function targetJournal() {
  let id = 0;
  return new ExecutionJournal({ journal_id: 'journal-1', create_id: (kind) => `${kind}-${++id}`, hash_event: (event) => `hash-${event.seq}` });
}
async function root() { const path = await mkdtemp(join(tmpdir(), 'blockagent-org-kernel-')); roots.push(path); return path; }

class OrganizationKernelPort implements ExecutionPort {
  readonly managed;
  constructor(
    authority: OrganizationTaskAuthority,
    readonly committer: DurableObservationCommitter,
  ) { this.managed = snapshotManagedCatalogEntry(organizationTaskPolicyCatalogEntry(authority)); }
  async generate_turn(input: GenerateTurnInput): Promise<ProposedTurn> {
    await input.commit_context?.({ version: 1, run_id: input.run_id, turn_id: input.turn_id, content_sha256: 'a'.repeat(64), content_bytes: 1, projection_sha256: 'b'.repeat(64), storage: 'deferred_blob_v1' });
    if (input.turn_id.endsWith('turn-2')) return { kind: 'calls', turn_id: input.turn_id, calls: [], telemetry: { snapshot_hash: 's', segment_hashes: {}, per_tier_bytes: {} } };
    return { kind: 'calls', turn_id: input.turn_id, calls: [{ id: 'call-1', name: 'organization_assistant.task_mutate', args: { operation: 'complete', task_ref: 'opaque-task-a', terminal_state: 'done' } }], telemetry: { snapshot_hash: 's', segment_hashes: {}, per_tier_bytes: {} } };
  }
  async describe_command(): Promise<ManagedCommandDeclaration> { return EXTERNAL; }
  async authorize_command(call: ProposedCall, envelope: InvocationEnvelopeV1): Promise<AuthorizationOutcome> { return { kind: 'allowed', grant: { call_id: call.id, policy_epoch: 'epoch-1', deadline_at: envelope.deadline_at, token: 'grant-1' } }; }
  execute_command(call: ProposedCall, envelope: InvocationEnvelopeV1): Promise<InvocationOutcome> { return executeManagedCommand(this.managed, call.args, envelope); }
  reconcile_command(call: ProposedCall, envelope: InvocationEnvelopeV1): Promise<ReconciliationOutcome> { return reconcileManagedCommand(this.managed, call.args, envelope); }
  commit_command_receipt(request: CommandReceiptCommitRequestV1) { return this.committer.commit_command_receipt(request); }
  commit_observation(request: ObservationCommitRequestV1) { return this.committer.commit_observation(request); }
}

async function runtime(path: string, client: OrganizationTaskAuthority, fault_hook?: ConstructorParameters<typeof ExecutionKernel>[0]['fault_hook'], now: () => string = () => '2026-07-14T00:00:00.000Z') {
  let id = 0; const instance = randomUUID(); const next = (kind = 'id') => `${kind}-${instance}-${++id}`;
  const observation = createObservationAppendAuthority({ managed_declarations: { 'organization_assistant.task_mutate': EXTERNAL } });
  const authority = createKernelExecutionAuthority({ authority_id: 'kernel', authority_version: 1, semantics_sha256: '8'.repeat(64) });
  const evidence = createEvidenceAttestationAuthority({ authority_id: 'evidence', authority_version: 1, semantics_sha256: '7'.repeat(64), accepted_history: [], verifiers: { 'organization-node': organizationTaskEvidencePolicy() } });
  const baseIo = createNodeJournalIo();
  const journal = await JsonlExecutionJournal.open(path, { journal_id: 'org-kernel-journal', create_id: next, io: { ...baseIo, syncDirectory: async (directory) => { try { await baseIo.syncDirectory(directory); } catch (error) { const code = (error as NodeJS.ErrnoException).code; if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EINVAL')) throw error; } } }, observation_authority: observation, kernel_authority: authority, evidence_authority: evidence });
  const trigger = Object.values(journal.state.triggers)[0];
  const admitted = trigger === undefined ? await new OrganizationAdmissionAdapter({ authority: 'organization-node', organization_id: 'org-a' }).admit(journal, { source: 'task_event', delivery_dedupe_key: 'task-event-1', object_ref: 'opaque-task-a', source_revision: 7 }) : { admission_id: trigger.trigger_id };
  const committer = new DurableObservationCommitter({ journal, authority: observation, create_event_id: () => next('receipt') });
  const port = new OrganizationKernelPort(client, committer);
  const kernel = new ExecutionKernel({ journal, outcome_handle: issueKernelOutcomeHandle(authority), command_handle: issueKernelCommandHandle(authority), control_handle: issueKernelControlHandle(authority), recovery_handle: issueKernelRecoveryHandle(authority), terminal_handle: issueKernelTerminalHandle(authority), turn_handle: issueKernelTurnFinishHandle(authority), blocker_handle: issueKernelBlockerProjectionHandle(authority), progress_tracker: new ProgressTracker({ journal, finalizer: issueKernelProgressFinalizerHandle(authority), create_event_id: () => next('progress') }), completion_gate: new CompletionGate(journal), create_id: next, now, limits: { max_turns: 2, max_commands: 2, deadline_ms: 60_000 }, ...(fault_hook === undefined ? {} : { fault_hook }) });
  const completion_attestor = new CompletionEvidenceAttestor({ journal, verifier: issueEvidenceVerifierHandle(evidence, 'organization-node'), create_event_id: () => next('evidence') });
  return { journal, kernel, port, admitted, evidence, completion_attestor };
}

describe('Organization Node execution integration', () => {
  test('admission composition maps IM, task events, and scans for one object to one Objective', async () => {
    const journal = targetJournal();
    const composition = new OrganizationAdmissionComposition({ adapter: new OrganizationAdmissionAdapter({ authority: 'organization-node', organization_id: 'org-a' }), port: journal });
    await composition.im_trigger({ delivery_dedupe_key: 'im-1', object_ref: 'opaque-task-a', source_revision: 1, delivery_binding_ref: 'org-delivery:im-binding-a' });
    await composition.task_event({ delivery_dedupe_key: 'task-2', object_ref: 'opaque-task-a', source_revision: 2 });
    await composition.scheduled_scan({ delivery_dedupe_key: 'scan-3', object_ref: 'opaque-task-a', source_revision: 3 });
    expect(Object.keys(journal.state.objectives)).toHaveLength(1);
    expect(Object.keys(journal.state.triggers)).toHaveLength(3);
  });

  test('fences completion when authorization advances after gate evaluation but before terminal serialization', async () => {
    const path = await root();
    const service = new DurableOrganizationTaskAuthority({ dir: join(path, 'organization-node'), evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-epoch-fence' }) });
    const client = new OrganizationTaskAuthority({ transport: { mutate: (request) => service.reserve({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request), status: (request) => service.status({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request) }, evidence_key: evidenceKey });
    const crashed = await runtime(path, client, async (point) => { if (point === 'after_receipt_sync') throw new Error('crash after receipt'); });
    await expect(crashed.kernel.execute_admission(crashed.admitted.admission_id, crashed.port)).rejects.toThrow('crash after receipt');
    await crashed.journal.close();
    let kernel: ExecutionKernel | undefined;
    let activeJournal: Awaited<ReturnType<typeof runtime>>['journal'] | undefined;
    const active = await runtime(path, client, async (point) => {
      if (point === 'after_completion_gate_before_terminal') {
        await kernel!.revoke_authorization({ version: 1, run_id: Object.values(activeJournal!.state.objectives)[0]!.active_run_id!, request_id: 'epoch-after-gate', reason: 'epoch advanced after gate' });
      }
    });
    activeJournal = active.journal;
    kernel = active.kernel;
    const committed = active.journal.state.command_receipts_by_call_id['call-1']!;
    const runId = committed.envelope.run_id;
    const provenance = { event_id: committed.command_receipt_event_id, journal_seq: committed.journal_seq, event_family: 'command.receipt_committed', receipt_id: committed.command_receipt_event_id } as const;
    await active.completion_attestor.attest({ version: 1, evidence_id: 'epoch-after-gate-evidence', objective_id: committed.envelope.objective_id, run_id: runId, requirement_id: 'organization-task-terminal', source: provenance });
    await expect(active.kernel.complete_if_satisfied(runId)).resolves.toMatchObject({ stop_reason: 'authorization_revoked' });
    expect(active.journal.state.runs[runId]!.state).toBe('blocked');
    await active.journal.close(); service.close();
  });

  test('drives a higher-revision Organization cancellation through durable Kernel control for the active canonical Objective', async () => {
    const path = await root();
    const service = new DurableOrganizationTaskAuthority({ dir: join(path, 'organization-node'), evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-cancel-control' }) });
    const client = new OrganizationTaskAuthority({ transport: { mutate: (request) => service.reserve({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request), status: (request) => service.status({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request) }, evidence_key: evidenceKey });
    const crashed = await runtime(path, client, async (point) => { if (point === 'after_receipt_sync') throw new Error('crash after receipt'); });
    await expect(crashed.kernel.execute_admission(crashed.admitted.admission_id, crashed.port)).rejects.toThrow('crash after receipt');
    await crashed.journal.close();
    const active = await runtime(path, client);
    const objective = Object.values(active.journal.state.objectives)[0]!;
    const cancellation = await new OrganizationAdmissionAdapter({ authority: 'organization-node', organization_id: 'org-a' }).admit(active.journal, {
      source: 'scheduled_scan', delivery_dedupe_key: 'cancel-active-objective', object_ref: 'opaque-task-a', source_revision: 8, terminal_operation: 'cancel',
    });
    expect(Object.keys(active.journal.state.objectives)).toHaveLength(1);
    expect(active.journal.state.objectives[objective.objective_id]!.completion.requirements[0]!.expected_state).toBe('complete');
    await expect(active.kernel.execute_admission(cancellation.admission_id, active.port)).resolves.toMatchObject({ stop_reason: 'cancelled' });
    const control = Object.values(active.journal.state.kernel_controls_by_request_id).find((item) => item.action === 'cancel')!;
    expect(control).toMatchObject({
      action: 'cancel', run_id: objective.active_run_id, authorization_epoch: 1,
    });
    expect(active.journal.events.filter((event) => event.seq > control.journal_seq && event.payload.type.startsWith('command.'))).toHaveLength(0);
    expect(active.journal.state.objectives[objective.objective_id]!.state).toBe('cancelled');
    await active.journal.close(); service.close();
  });

  test('fences an admitted cancellation that arrives while provider generation is blocked before command dispatch', async () => {
    const path = await root();
    const service = new DurableOrganizationTaskAuthority({ dir: join(path, 'organization-node'), evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-generation-race' }) });
    const client = new OrganizationTaskAuthority({ transport: { mutate: (request) => service.reserve({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request), status: (request) => service.status({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request) }, evidence_key: evidenceKey });
    const active = await runtime(path, client);
    let releaseGeneration: (() => void) | undefined;
    let generationBlockedResolve!: () => void;
    const generationBlocked = new Promise<void>((resolve) => { generationBlockedResolve = resolve; });
    let firstGeneration = true;
    active.port.generate_turn = async (input) => {
      await input.commit_context?.({ version: 1, run_id: input.run_id, turn_id: input.turn_id, content_sha256: 'a'.repeat(64), content_bytes: 1, projection_sha256: 'b'.repeat(64), storage: 'deferred_blob_v1' });
      if (firstGeneration) {
        firstGeneration = false;
        generationBlockedResolve();
        await new Promise<void>((resolve) => { releaseGeneration = resolve; });
        return { kind: 'calls', turn_id: input.turn_id, calls: [{ id: 'call-1', name: 'organization_assistant.task_mutate', args: { operation: 'complete', task_ref: 'opaque-task-a', terminal_state: 'done' } }], telemetry: { snapshot_hash: 's', segment_hashes: {}, per_tier_bytes: {} } };
      }
      return { kind: 'calls', turn_id: input.turn_id, calls: [], telemetry: { snapshot_hash: 's', segment_hashes: {}, per_tier_bytes: {} } };
    };
    let dispatches = 0;
    const originalExecute = active.port.execute_command.bind(active.port);
    active.port.execute_command = async (call, envelope) => { dispatches += 1; return originalExecute(call, envelope); };

    const driving = active.kernel.execute_admission(active.admitted.admission_id, active.port);
    await generationBlocked;
    await new OrganizationAdmissionAdapter({ authority: 'organization-node', organization_id: 'org-a' }).admit(active.journal, {
      source: 'scheduled_scan', delivery_dedupe_key: 'cancel-during-generation', object_ref: 'opaque-task-a', source_revision: 8, terminal_operation: 'cancel',
    });
    releaseGeneration!();

    await expect(driving).resolves.toMatchObject({ stop_reason: 'cancelled' });
    const control = Object.values(active.journal.state.kernel_controls_by_request_id).find((item) => item.action === 'cancel')!;
    const terminal = active.journal.events.find((event) => event.payload.type === 'run.terminal')!;
    expect(dispatches).toBe(0);
    expect(active.journal.events.filter((event) => event.payload.type === 'command.dispatched')).toHaveLength(0);
    expect(control.journal_seq).toBeLessThan(terminal.seq);
    expect(active.journal.state.runs[control.run_id]!.authorization_epoch).toBe(1);
    await active.journal.close(); service.close();
  });

  test('rechecks admitted cancellation after durable dispatch before invoking an external command', async () => {
    const path = await root();
    const service = new DurableOrganizationTaskAuthority({ dir: join(path, 'organization-node'), evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-dispatch-race' }) });
    const client = new OrganizationTaskAuthority({ transport: { mutate: (request) => service.reserve({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request), status: (request) => service.status({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request) }, evidence_key: evidenceKey });
    let active: Awaited<ReturnType<typeof runtime>> | undefined;
    const created = await runtime(path, client, async (point) => {
      if (point === 'before_command_send') {
        await new OrganizationAdmissionAdapter({ authority: 'organization-node', organization_id: 'org-a' }).admit(active!.journal, {
          source: 'task_event', delivery_dedupe_key: 'cancel-after-dispatch', object_ref: 'opaque-task-a', source_revision: 8, terminal_operation: 'cancel',
        });
      }
    });
    active = created;
    let dispatches = 0;
    const originalExecute = created.port.execute_command.bind(created.port);
    created.port.execute_command = async (call, envelope) => { dispatches += 1; return originalExecute(call, envelope); };

    await expect(created.kernel.execute_admission(created.admitted.admission_id, created.port)).resolves.toMatchObject({ stop_reason: 'cancelled' });
    const control = Object.values(created.journal.state.kernel_controls_by_request_id).find((item) => item.action === 'cancel')!;
    expect(dispatches).toBe(0);
    expect(created.journal.state.runs[control.run_id]!.authorization_epoch).toBe(1);
    expect(created.journal.events.filter((event) => event.seq > control.journal_seq && event.payload.type === 'command.dispatched')).toHaveLength(0);
    await created.journal.close(); service.close();
  });

  test('reconciles an unresolved Organization external mutation before cancellation terminalization', async () => {
    const path = await root();
    const service = new DurableOrganizationTaskAuthority({ dir: join(path, 'organization-node'), evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-unresolved-cancel' }) });
    const client = new OrganizationTaskAuthority({ transport: { mutate: (request) => service.reserve({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request), status: (request) => service.status({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request) }, evidence_key: evidenceKey });
    const initial = await runtime(path, client, async (point) => { if (point === 'after_command_send') throw new Error('crash after external send'); });
    await expect(initial.kernel.execute_admission(initial.admitted.admission_id, initial.port)).rejects.toThrow('crash after external send');
    await initial.journal.close();
    const recovered = await runtime(path, client);
    const objective = Object.values(recovered.journal.state.objectives)[0]!;
    const cancellation = await new OrganizationAdmissionAdapter({ authority: 'organization-node', organization_id: 'org-a' }).admit(recovered.journal, {
      source: 'task_event', delivery_dedupe_key: 'cancel-unresolved', object_ref: 'opaque-task-a', source_revision: 8, terminal_operation: 'cancel',
    });
    const runId = objective.active_run_id!;
    await expect(recovered.kernel.execute_admission(cancellation.admission_id, recovered.port)).resolves.toMatchObject({ stop_reason: 'command_uncertain' });
    expect(recovered.journal.state.runs[runId]!.termination_intent).toMatchObject({ action: 'cancel' });
    await recovered.kernel.reconcile({ version: 1, run_id: runId, request_id: 'reconcile-organization-cancel' }, recovered.port);
    expect(recovered.journal.state.runs[runId]!.state).toBe('cancelled');
    const control = Object.values(recovered.journal.state.kernel_controls_by_request_id).find((item) => item.action === 'cancel');
    const reconcile = recovered.journal.state.kernel_controls_by_request_id['reconcile-organization-cancel']!;
    expect(control!.journal_seq).toBeLessThan(reconcile.journal_seq);
    await recovered.journal.close(); service.close();
  });

  test('reopens after durable Organization cancellation control before terminal publication without reordering it', async () => {
    const path = await root();
    const service = new DurableOrganizationTaskAuthority({ dir: join(path, 'organization-node'), evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-control-reopen' }) });
    const client = new OrganizationTaskAuthority({ transport: { mutate: (request) => service.reserve({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request), status: (request) => service.status({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request) }, evidence_key: evidenceKey });
    const initial = await runtime(path, client, async (point) => { if (point === 'after_receipt_sync') throw new Error('crash after receipt'); });
    await expect(initial.kernel.execute_admission(initial.admitted.admission_id, initial.port)).rejects.toThrow('crash after receipt');
    await initial.journal.close();
    const interrupted = await runtime(path, client, async (point) => { if (point === 'after_journal_sync:kernel.control_committed') throw new Error('crash after cancellation control'); });
    const cancellation = await new OrganizationAdmissionAdapter({ authority: 'organization-node', organization_id: 'org-a' }).admit(interrupted.journal, {
      source: 'scheduled_scan', delivery_dedupe_key: 'cancel-reopen-order', object_ref: 'opaque-task-a', source_revision: 8, terminal_operation: 'cancel',
    });
    await expect(interrupted.kernel.execute_admission(cancellation.admission_id, interrupted.port)).rejects.toThrow('crash after cancellation control');
    const control = Object.values(interrupted.journal.state.kernel_controls_by_request_id).find((item) => item.action === 'cancel')!;
    await interrupted.journal.close();
    const recovered = await runtime(path, client);
    await expect(recovered.kernel.execute_admission(cancellation.admission_id, recovered.port)).resolves.toMatchObject({ stop_reason: 'cancelled' });
    const controls = Object.values(recovered.journal.state.kernel_controls_by_request_id).filter((item) => item.action === 'cancel');
    expect(controls).toHaveLength(1);
    const terminal = recovered.journal.events.find((event) => event.payload.type === 'run.terminal')!;
    expect(control.journal_seq).toBeLessThan(terminal.seq);
    await recovered.journal.close(); service.close();
  });

  test('reopens Kernel after remote commit before local receipt and reconciles without redispatch', async () => {
    const path = await root(); let mutations = 0;
    const service = new DurableOrganizationTaskAuthority({ dir: join(path, 'organization-node'), evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => ({ source_revision: 7, receipt_id: `opaque-r-${++mutations}`, secret: 'explicit-secret', raw_target: 'https://authority.internal/task/42', nested: { mutable: { token: 'nested-secret' } } }) });
    const client = new OrganizationTaskAuthority({ transport: { mutate: (request) => service.reserve({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request), status: (request) => service.status({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request) }, evidence_key: evidenceKey });
    const first = await runtime(path, client, async (point) => { if (point === 'after_external_commit') throw new Error('simulated process crash'); });
    await expect(first.kernel.execute_admission(first.admitted.admission_id, first.port)).rejects.toThrow('simulated process crash');
    expect(mutations).toBe(1);
    const key = first.journal.state.kernel_calls_by_call_id['call-1']!.envelope.idempotency_key;
    expect(service.inspect({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, key)).toMatchObject({ state: 'receipt' });
    await first.journal.close();
    service.close();

    const reopenedService = new DurableOrganizationTaskAuthority({ dir: join(path, 'organization-node'), evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => { throw new Error('remote mutation must not be repeated'); } });
    const remote = reopenedService.inspect({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, key)!;
    expect(remote).toMatchObject({ state: 'receipt' });
    let reopenedMutate = 0; let reopenedStatus = 0;
    const reopenedClient = new OrganizationTaskAuthority({ transport: { mutate: (request) => { reopenedMutate += 1; return reopenedService.reserve({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request); }, status: (request) => { reopenedStatus += 1; return reopenedService.status({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request); } }, evidence_key: evidenceKey });
    const recovered = await runtime(path, reopenedClient);
    await expect(reopenedClient.status({ call_id: remote.call_id, idempotency_key: key, request_sha256: remote.request_sha256 })).resolves.toMatchObject({ kind: 'receipt' });
    const runId = Object.values(recovered.journal.state.objectives)[0]!.active_run_id!;
    await recovered.kernel.reconcile({ version: 1, run_id: runId, request_id: 'reconcile-remote-task' }, recovered.port);
    expect(mutations).toBe(1);
    expect(reopenedMutate).toBe(0);
    expect(reopenedStatus).toBeGreaterThan(0);
    expect(Object.keys(recovered.journal.state.command_receipts_by_call_id)).toContain('call-1');
    const committed = recovered.journal.state.command_receipts_by_call_id['call-1']!;
    expect(committed.receipt).toEqual({ kind: 'succeeded', call_id: 'call-1', result: expect.objectContaining({ kind: 'organization_task_terminal', receipt_id: 'opaque-r-1' }) });
    if (committed.receipt.kind !== 'succeeded') throw new Error('Organization receipt unexpectedly rejected');
    expect(JSON.stringify(committed.receipt.result)).not.toContain('explicit-secret');
    expect(JSON.stringify(committed.receipt.result)).not.toContain('authority.internal');
    expect(JSON.stringify(committed.receipt.result)).not.toContain('nested-secret');
    const provenance = { event_id: committed.command_receipt_event_id, journal_seq: committed.journal_seq, event_family: 'command.receipt_committed', receipt_id: committed.command_receipt_event_id } as const;
    const source = resolveVerifierSource(issueEvidenceVerifierHandle(recovered.evidence, 'organization-node'), recovered.journal.state, provenance);
    expect(source.source_revision).toBe(7);
    await recovered.completion_attestor.attest({ version: 1, evidence_id: 'attested-org-terminal', objective_id: source.objective_id, run_id: source.run_id, requirement_id: 'organization-task-terminal', source: provenance });
    await expect(recovered.kernel.complete_if_satisfied(runId)).resolves.toMatchObject({ stop_reason: 'completed' });
    expect(recovered.journal.state.objectives[source.objective_id]!.state).toBe('completed');
    const tampered = structuredClone(recovered.journal.state);
    const tamperedResult = (tampered.command_receipts_by_call_id['call-1']!.receipt as { result: Record<string, unknown> }).result;
    tamperedResult.object_ref = 'opaque-other-task';
    expect(organizationTaskEvidencePolicy().resolve_source({ state: tampered, provenance: source })).toBeUndefined();
    tamperedResult.object_ref = 'opaque-task-a';
    tamperedResult.source_revision = 6;
    expect(organizationTaskEvidencePolicy().resolve_source({ state: tampered, provenance: source })).toBeUndefined();
    tamperedResult.source_revision = 7;
    tamperedResult.request_sha256 = 'f'.repeat(64);
    expect(organizationTaskEvidencePolicy().resolve_source({ state: tampered, provenance: source })).toBeUndefined();
    tamperedResult.request_sha256 = (committed.receipt as { result: Record<string, unknown> }).result.request_sha256;
    tamperedResult.binding_sha256 = 'e'.repeat(64);
    expect(organizationTaskEvidencePolicy().resolve_source({ state: tampered, provenance: source })).toBeUndefined();
    tamperedResult.binding_sha256 = (committed.receipt as { result: Record<string, unknown> }).result.binding_sha256;
    for (const field of ['organization_id', 'objective_id', 'run_id', 'call_id', 'receipt_id'] as const) {
      const original = tamperedResult[field];
      tamperedResult[field] = `tampered-${field}`;
      expect(organizationTaskEvidencePolicy().resolve_source({ state: tampered, provenance: source })).toBeUndefined();
      tamperedResult[field] = original;
    }
    await recovered.journal.close();
    reopenedService.close();
  });

  test.each([
    ['cancel', 'cancelled', (kernel: ExecutionKernel, run_id: string) => kernel.cancel({ version: 1, run_id, request_id: 'cancel-before-completion', reason: 'operator cancelled' })],
    ['revocation', 'authorization_revoked', (kernel: ExecutionKernel, run_id: string) => kernel.revoke_authorization({ version: 1, run_id, request_id: 'revoke-before-completion', reason: 'authorization revoked' })],
  ] as const)('fences %s control before committing an evidence-only completion', async (_name, expected, control) => {
    const path = await root();
    const service = new DurableOrganizationTaskAuthority({ dir: join(path, 'organization-node'), evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-fence' }) });
    const client = new OrganizationTaskAuthority({ transport: { mutate: (request) => service.reserve({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request), status: (request) => service.status({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request) }, evidence_key: evidenceKey });
    const crashed = await runtime(path, client, async (point) => { if (point === 'after_receipt_sync') throw new Error('crash after receipt'); });
    await expect(crashed.kernel.execute_admission(crashed.admitted.admission_id, crashed.port)).rejects.toThrow('crash after receipt');
    await crashed.journal.close();
    const active = await runtime(path, client);
    const run_id = Object.values(active.journal.state.objectives)[0]!.active_run_id!;
    const committed = active.journal.state.command_receipts_by_call_id['call-1']!;
    const provenance = { event_id: committed.command_receipt_event_id, journal_seq: committed.journal_seq, event_family: 'command.receipt_committed', receipt_id: committed.command_receipt_event_id } as const;
    const source = resolveVerifierSource(issueEvidenceVerifierHandle(active.evidence, 'organization-node'), active.journal.state, provenance);
    await active.completion_attestor.attest({ version: 1, evidence_id: `attested-${expected}`, objective_id: source.objective_id, run_id: source.run_id, requirement_id: 'organization-task-terminal', source: provenance });
    await control(active.kernel, run_id);
    await expect(active.kernel.complete_if_satisfied(run_id)).resolves.toMatchObject({ stop_reason: expected });
    expect(active.journal.state.objectives[source.objective_id]!.state).not.toBe('completed');
    await active.journal.close(); service.close();
  });

  test('fences an expired deadline before committing an evidence-only completion', async () => {
    const path = await root(); let now = '2026-07-14T00:00:00.000Z';
    const service = new DurableOrganizationTaskAuthority({ dir: join(path, 'organization-node'), evidence_key: evidenceKey, now: () => now, mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-deadline' }) });
    const client = new OrganizationTaskAuthority({ transport: { mutate: (request) => service.reserve({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request), status: (request) => service.status({ organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' }, request) }, evidence_key: evidenceKey });
    const crashed = await runtime(path, client, async (point) => { if (point === 'after_receipt_sync') throw new Error('crash after receipt'); }, () => now);
    await expect(crashed.kernel.execute_admission(crashed.admitted.admission_id, crashed.port)).rejects.toThrow('crash after receipt');
    await crashed.journal.close();
    const active = await runtime(path, client, undefined, () => now);
    const run_id = Object.values(active.journal.state.objectives)[0]!.active_run_id!;
    const committed = active.journal.state.command_receipts_by_call_id['call-1']!;
    const provenance = { event_id: committed.command_receipt_event_id, journal_seq: committed.journal_seq, event_family: 'command.receipt_committed', receipt_id: committed.command_receipt_event_id } as const;
    const source = resolveVerifierSource(issueEvidenceVerifierHandle(active.evidence, 'organization-node'), active.journal.state, provenance);
    await active.completion_attestor.attest({ version: 1, evidence_id: 'attested-deadline', objective_id: source.objective_id, run_id: source.run_id, requirement_id: 'organization-task-terminal', source: provenance });
    now = '2026-07-14T00:02:00.000Z';
    await expect(active.kernel.complete_if_satisfied(run_id)).resolves.toMatchObject({ stop_reason: 'deadline_exceeded' });
    expect(active.journal.state.objectives[source.objective_id]!.state).not.toBe('completed');
    await active.journal.close(); service.close();
  });
});
