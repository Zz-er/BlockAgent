import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { CAP, PolicyEngine } from '@block-agent/core/core/policy.js';
import type { ManagedCommandDeclaration } from '@block-agent/core/app/types.js';
import type {
  AuthorizationGrant, AuthorizationOutcome, BoundDeliveryHandle, CommandReceiptCommitRequestV1,
  DeliveryBindingResolver, DeliveryInvocationOutcomeV1, DeliveryReconciliationOutcomeV1,
  ExecutionPort, GenerateTurnInput, InvocationEnvelopeV1, ObjectiveAdmissionV1,
  ObservationCommitRequestV1, ProposedCall,
} from '@block-agent/core/runtime/execution_contract.js';
import { CompletionEvidenceAttestor } from '../src/completion.js';
import { CompletionGate } from '../src/completion.js';
import {
  createEvidenceAttestationAuthority, issueEvidenceVerifierHandle,
} from '../src/evidence_authority.js';
import {
  DeliveryEvidenceAttestor, createDeliveryEvidenceVerifierPolicy,
} from '../src/final_delivery.js';
import { ExecutionKernel, type KernelTimeoutRunner } from '../src/kernel.js';
import { ExecutionJournal } from '../src/journal.js';
import { canonicalJournalJson } from '../src/jsonl_journal.js';
import { ProgressTracker } from '../src/progress.js';
import { issueKernelProgressFinalizerHandle } from '../src/kernel_authority.js';
import { READ, ScriptedPort, TELEMETRY, fixture } from './kernel_test_support.js';

const SUBJECT = {
  authority: 'im-service', organization_id: 'org-1', object_type: 'conversation', object_id: 'conv-1',
};
const REPLY: ObjectiveAdmissionV1 = {
  version: 1, delivery_dedupe_key: 'trigger-delivery-1', canonical_subject: SUBJECT,
  source_revision: 1, delivery_binding_ref: 'binding-1',
  completion_contract: {
    version: 1, mode: 'reply', delivery_binding_ref: 'binding-1', requirements: [{
      requirement_id: 'reply-delivered', kind: 'delivery_receipt', subject: SUBJECT,
      minimum_source_revision: 1, trusted_issuers: ['im-delivery'], expected_state: 'sent',
    }],
  },
};

class DeliveryHandle implements BoundDeliveryHandle {
  readonly binding_ref = 'binding-1';
  deliveries: { text: string; envelope: InvocationEnvelopeV1 }[] = [];
  deliverOutcome: DeliveryInvocationOutcomeV1 = {
    kind: 'receipt', receipt: { message_id: 'message-1', seq: 3 }, binding_ref: 'binding-1',
    request_sha256: '', idempotency_key: '',
  };
  reconcileOutcome: DeliveryReconciliationOutcomeV1 = { kind: 'pending' };
  delivery_gate?: Promise<void>;
  delivery_error?: Error;
  on_delivery?: () => void;
  request_digest(text: string) { return deliveryDigest(this.binding_ref, text); }
  async deliver(text: string, envelope: InvocationEnvelopeV1) {
    this.deliveries.push({ text, envelope }); this.on_delivery?.(); await this.delivery_gate;
    if (this.delivery_error !== undefined) throw this.delivery_error;
    return this.deliverOutcome.kind === 'receipt' ? { ...this.deliverOutcome,
      request_sha256: this.request_digest(text), idempotency_key: envelope.idempotency_key } : this.deliverOutcome;
  }
  async reconcile(_envelope: InvocationEnvelopeV1) { return this.reconcileOutcome; }
}

class PolicyBackedPort implements ExecutionPort {
  readonly base: ScriptedPort;
  readonly declaration: ManagedCommandDeclaration;
  allowedInvokers: readonly ('kernel' | 'agent' | 'user' | 'app')[] | null;
  capabilities: readonly string[];
  authorizations = 0;
  readonly #policy: PolicyEngine;

  constructor(base: ScriptedPort, options: {
    allowed_invokers: readonly ('kernel' | 'agent' | 'user' | 'app')[] | null;
    capabilities: readonly string[];
  }) {
    this.base = base; this.declaration = base.declaration;
    this.allowedInvokers = options.allowed_invokers; this.capabilities = options.capabilities;
    this.#policy = new PolicyEngine({
      capability_resolver: () => this.capabilities.map((name) => ({ name })),
      allowed_invokers_resolver: () => this.allowedInvokers,
    });
  }

  generate_turn(input: GenerateTurnInput) { return this.base.generate_turn(input); }
  describe_command(_call: ProposedCall) { return Promise.resolve(structuredClone(this.declaration)); }
  async authorize_command(call: ProposedCall, envelope: InvocationEnvelopeV1): Promise<AuthorizationOutcome> {
    this.authorizations += 1;
    const decision = this.#policy.check({ full_name: call.name, args: call.args },
      { invoker: 'kernel', identity: 'execution-kernel' });
    if (decision.kind === 'deny') return { kind: 'denied', reason: decision.reason };
    if (decision.kind === 'pending') return { kind: 'approval_required', approval_id: decision.token };
    return { kind: 'allowed', grant: { call_id: call.id, policy_epoch: 'real-policy-v1',
      deadline_at: envelope.deadline_at, token: 'real-policy-grant' } };
  }
  execute_command(call: ProposedCall, envelope: InvocationEnvelopeV1, grant: AuthorizationGrant) {
    return this.base.execute_command(call, envelope, grant);
  }
  reconcile_command(call: ProposedCall, envelope: InvocationEnvelopeV1) {
    return this.base.reconcile_command(call, envelope);
  }
  commit_command_receipt(request: CommandReceiptCommitRequestV1) {
    return this.base.commit_command_receipt(request);
  }
  commit_observation(request: ObservationCommitRequestV1) { return this.base.commit_observation(request); }
}

async function setup(handle: DeliveryHandle, fault_hook?: (point: string) => void | Promise<void>,
  now: () => string = () => '2026-07-14T00:00:00.000Z', timeout_runner?: KernelTimeoutRunner) {
  const authority = createEvidenceAttestationAuthority({
    authority_id: 'evidence', authority_version: 1, semantics_sha256: '9'.repeat(64),
    accepted_history: [], verifiers: { 'im-delivery': createDeliveryEvidenceVerifierPolicy() },
  });
  const context = await fixture(READ, { admission: REPLY, evidence_authority: authority });
  const verifier = issueEvidenceVerifierHandle(authority, 'im-delivery');
  const attestor = new DeliveryEvidenceAttestor({
    journal: context.journal,
    attestor: new CompletionEvidenceAttestor({ journal: context.journal, verifier, create_event_id: () => context.next('evidence') }),
  });
  const resolver: DeliveryBindingResolver = { async resolve(ref) { return ref === 'binding-1' ? handle : null; } };
  const driver = new ExecutionKernel({
    journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
    control_handle: context.control, recovery_handle: context.recovery,
    terminal_handle: context.terminal, turn_handle: context.turn, blocker_handle: context.blocker,
    progress_tracker: context.progress, completion_gate: context.gate, create_id: context.next,
    delivery_handle: context.delivery, delivery_resolver: resolver, delivery_evidence_attestor: attestor,
    now, ...(fault_hook === undefined ? {} : { fault_hook }),
    ...(timeout_runner === undefined ? {} : { run_with_timeout: timeout_runner }),
    limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 },
  });
  return { context, driver, authority, verifier, resolver };
}

function recoveredDriver(
  setupResult: Awaited<ReturnType<typeof setup>>,
  now: () => string = () => '2026-07-14T00:00:00.000Z',
  timeoutRunner?: KernelTimeoutRunner,
) {
  const { context, authority, verifier, resolver } = setupResult;
  const journal = new ExecutionJournal({ journal_id: 'journal-1', create_id: (kind) => context.next(kind),
    hash_event: (event) => `hash-${event.seq}`, initial_events: context.journal.events,
    evidence_authority: authority, kernel_authority: context.kernel_authority });
  const attestor = new DeliveryEvidenceAttestor({ journal, attestor: new CompletionEvidenceAttestor({ journal, verifier,
    create_event_id: () => context.next('evidence') }) });
  return { journal, driver: new ExecutionKernel({ journal, outcome_handle: context.outcome, command_handle: context.command,
    control_handle: context.control, recovery_handle: context.recovery, terminal_handle: context.terminal,
    turn_handle: context.turn, blocker_handle: context.blocker, delivery_handle: context.delivery,
    delivery_resolver: resolver, delivery_evidence_attestor: attestor,
    progress_tracker: new ProgressTracker({ journal, finalizer: issueKernelProgressFinalizerHandle(context.kernel_authority),
      create_event_id: () => context.next('progress') }), completion_gate: new CompletionGate(journal),
    create_id: context.next, now, ...(timeoutRunner === undefined ? {} : { run_with_timeout: timeoutRunner }),
    limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 } }) };
}

describe('safe final delivery', () => {
  it('dispatches through the real Core PolicyEngine with the exact Kernel capability', async () => {
    const handle = new DeliveryHandle(); const { context, driver } = await setup(handle);
    const scripted = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });
    const port = new PolicyBackedPort(scripted, {
      allowed_invokers: ['kernel'], capabilities: [CAP.reply_current_trigger],
    });
    await expect(driver.execute_admission(context.admission_id, port)).resolves.toMatchObject({ stop_reason: 'completed' });
    expect(port.authorizations).toBe(1); expect(handle.deliveries).toHaveLength(1);
  });

  it.each([
    ['missing Kernel invoker', null, [CAP.reply_current_trigger]],
    ['excess capability', ['kernel'] as const, [CAP.reply_current_trigger, CAP.net_http]],
  ])('denies delivery with real Core policy for %s', async (_label, allowed, capabilities) => {
    const handle = new DeliveryHandle(); const { context, driver } = await setup(handle);
    const scripted = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });
    const port = new PolicyBackedPort(scripted, { allowed_invokers: allowed, capabilities });
    await expect(driver.execute_admission(context.admission_id, port))
      .resolves.toMatchObject({ stop_reason: 'permission_denied' });
    expect(handle.deliveries).toHaveLength(0);
  });

  it('reconciles an in-flight bound delivery under its durable real-policy grant after policy revocation', async () => {
    const handle = new DeliveryHandle(); let crash = true;
    const setupResult = await setup(handle, (point) => {
      if (point === 'after_external_commit' && crash) throw new Error('crash');
    });
    const scripted = new ScriptedPort({ declaration: READ, committer: setupResult.context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });
    const port = new PolicyBackedPort(scripted, {
      allowed_invokers: ['kernel'], capabilities: [CAP.reply_current_trigger],
    });
    await expect(setupResult.driver.execute_admission(setupResult.context.admission_id, port)).rejects.toThrow('crash');
    crash = false; port.allowedInvokers = null;
    handle.reconcileOutcome = { kind: 'receipt', receipt: { message_id: 'message-1', seq: 3 },
      binding_ref: 'binding-1', request_sha256: handle.request_digest('answer'),
      idempotency_key: handle.request_digest('answer') };
    const recovered = recoveredDriver(setupResult);
    await expect(recovered.driver.execute_admission(setupResult.context.admission_id, port))
      .resolves.toMatchObject({ stop_reason: 'completed' });
    expect(port.authorizations).toBe(1);
    expect(handle.deliveries).toHaveLength(1);
    expect(recovered.journal.state.kernel_deliveries_by_run_id[
      Object.values(recovered.journal.state.runs)[0]!.run_id
    ]?.binding_ref).toBe('binding-1');
  });

  it('preserves exact text and completes only after receipt, evidence, projection and gate', async () => {
    const handle = new DeliveryHandle();
    const { context, driver } = await setup(handle);
    const port = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'line 1\r\n中文  ', telemetry: TELEMETRY,
    }] });

    const result = await driver.execute_admission(context.admission_id, port);

    expect(result.stop_reason).toBe('completed');
    expect(handle.deliveries[0]?.text).toBe('line 1\r\n中文  ');
    const types = context.journal.events.map((event) => event.payload.type);
    const ordered = ['delivery.receipt_committed', 'completion.evidence_attested',
      'completion.blockers_projected', 'run.terminal', 'objective.terminal'];
    expect(ordered.map((type) => types.lastIndexOf(type as never))).toEqual(
      [...ordered.map((type) => types.lastIndexOf(type as never))].sort((a, b) => a - b),
    );
    expect(types.indexOf('delivery.authorized' as never)).toBeLessThan(types.indexOf('delivery.dispatched' as never));
    expect(port.calls.some((call) => call.startsWith('authorize:') && call.endsWith(':delivery'))).toBe(true);
  });

  it('fails closed when the binding or resolver is absent', async () => {
    const handle = new DeliveryHandle();
    const { context, driver } = await setup(handle);
    const port = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });
    (driver as unknown as { __test_only?: unknown }).__test_only = undefined;
    await context.journal.admit({ ...REPLY, delivery_dedupe_key: 'trigger-2', source_revision: 2 });
    // A new driver intentionally has no resolver; it must terminally fail without a send.
    const unavailable = new ExecutionKernel({
      journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
      control_handle: context.control, recovery_handle: context.recovery,
      terminal_handle: context.terminal, turn_handle: context.turn, blocker_handle: context.blocker,
      progress_tracker: context.progress, completion_gate: context.gate, create_id: context.next,
      delivery_handle: context.delivery, now: () => '2026-07-14T00:00:00.000Z',
      limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 },
    });
    const result = await unavailable.execute_admission(context.admission_id, port);
    expect(result.stop_reason).toBe('delivery_failed');
    expect(handle.deliveries).toHaveLength(0);
  });

  it('reconciles dispatched delivery after a crash and never sends it twice', async () => {
    const handle = new DeliveryHandle();
    let crash = true;
    const { context, driver, authority, verifier, resolver } = await setup(handle, (point) => {
      if (point === 'after_journal_sync:delivery.dispatched' && crash) throw new Error('crash');
    });
    const port = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });
    await expect(driver.execute_admission(context.admission_id, port)).rejects.toThrow('crash');
    expect(handle.deliveries).toHaveLength(0);
    crash = false;
    handle.reconcileOutcome = { kind: 'receipt', receipt: { message_id: 'message-1', seq: 3 },
      binding_ref: 'binding-1', request_sha256: handle.request_digest('answer'), idempotency_key: handle.request_digest('answer') };
    const journal = new ExecutionJournal({
      journal_id: 'journal-1', create_id: (kind) => context.next(kind),
      hash_event: (event) => `hash-${event.seq}`, initial_events: context.journal.events,
      evidence_authority: authority, kernel_authority: context.kernel_authority,
    });
    const recoveredAttestor = new DeliveryEvidenceAttestor({
      journal, attestor: new CompletionEvidenceAttestor({
        journal, verifier, create_event_id: () => context.next('evidence'),
      }),
    });
    const recovered = new ExecutionKernel({
      journal, outcome_handle: context.outcome, command_handle: context.command,
      control_handle: context.control, recovery_handle: context.recovery,
      terminal_handle: context.terminal, turn_handle: context.turn, blocker_handle: context.blocker,
      delivery_handle: context.delivery, delivery_resolver: resolver,
      delivery_evidence_attestor: recoveredAttestor,
      progress_tracker: new ProgressTracker({ journal,
        finalizer: issueKernelProgressFinalizerHandle(context.kernel_authority),
        create_event_id: () => context.next('progress') }),
      completion_gate: new CompletionGate(journal), create_id: context.next,
      now: () => '2026-07-14T00:00:00.000Z',
      limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 },
    });
    const result = await recovered.execute_admission(context.admission_id, port);
    expect(result.stop_reason).toBe('completed');
    expect(handle.deliveries).toHaveLength(0);
    expect(() => new ExecutionJournal({
      journal_id: 'journal-1', create_id: (kind) => context.next(kind),
      hash_event: (event) => `hash-${event.seq}`,
      initial_events: journal.events.map((event) => JSON.parse(canonicalJournalJson(event))),
      evidence_authority: authority, kernel_authority: context.kernel_authority,
    })).not.toThrow();
  });

  it('uses the Task 8 control epoch as a final pre-send fence', async () => {
    const handle = new DeliveryHandle();
    const entered = deferred<void>(); const release = deferred<void>();
    const { context, driver } = await setup(handle, async (point) => {
      if (point === 'before_external_commit') { entered.resolve(); await release.promise; }
    });
    const port = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });
    const execution = driver.execute_admission(context.admission_id, port);
    await entered.promise;
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    await driver.cancel({ version: 1, run_id: runId, request_id: 'cancel-delivery', reason: 'operator cancel' });
    release.resolve();
    const result = await execution;
    expect(result.stop_reason).toBe('cancelled');
    expect(handle.deliveries).toHaveLength(0);
    expect(context.journal.state.runs[runId]?.state).toBe('cancelled');
  });

  it('keeps a service-side pending outbox in awaiting_delivery without writing uncertain', async () => {
    const handle = new DeliveryHandle();
    handle.deliverOutcome = { kind: 'pending', binding_ref: 'binding-1', request_sha256: handle.request_digest('answer'),
      idempotency_key: handle.request_digest('answer') };
    const { context, driver } = await setup(handle);
    const port = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });
    const result = await driver.execute_admission(context.admission_id, port);
    expect(result.stop_reason).toBe('awaiting_delivery');
    expect(Object.values(context.journal.state.runs)[0]?.state).toBe('awaiting_delivery');
    expect(context.journal.events.map((event) => event.payload.type)).not.toContain('delivery.uncertain');
  });

  it('converges a deterministic delivery rejection to delivery_failed', async () => {
    const handle = new DeliveryHandle();
    handle.deliverOutcome = { kind: 'failed', code: 'remote_rejected' };
    const { context, driver } = await setup(handle);
    const port = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });
    const result = await driver.execute_admission(context.admission_id, port);
    expect(result.stop_reason).toBe('delivery_failed');
    expect(Object.values(context.journal.state.runs)[0]?.state).toBe('failed');
    expect(handle.deliveries).toHaveLength(1);
  });

  it('commits an in-flight old-epoch receipt and then applies the durable cancel intent', async () => {
    const handle = new DeliveryHandle(); const sent = deferred<void>(); const release = deferred<void>();
    handle.on_delivery = () => sent.resolve(); handle.delivery_gate = release.promise;
    const { context, driver } = await setup(handle);
    const port = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });
    const execution = driver.execute_admission(context.admission_id, port); await sent.promise;
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    await driver.cancel({ version: 1, run_id: runId, request_id: 'cancel-in-flight', reason: 'operator cancel' });
    expect(context.journal.state.runs[runId]?.termination_intent?.action).toBe('cancel');
    release.resolve(); const result = await execution;
    expect(result.stop_reason).toBe('cancelled');
    expect(context.journal.state.kernel_deliveries_by_run_id[runId]?.state).toBe('receipt_committed');
    expect(context.journal.state.runs[runId]?.state).toBe('cancelled');
  });

  it('commits deadline intent before recovering a prepared delivery and never sends it', async () => {
    const handle = new DeliveryHandle(); let crash = true; let instant = '2026-07-14T00:00:00.000Z';
    const setupResult = await setup(handle, (point) => {
      if (point === 'after_journal_sync:delivery.prepared' && crash) throw new Error('crash');
    }, () => instant);
    const { context, driver } = setupResult;
    const port = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });
    await expect(driver.execute_admission(context.admission_id, port)).rejects.toThrow('crash');
    crash = false; instant = '2026-07-14T00:01:01.000Z';
    const recovered = recoveredDriver(setupResult, () => instant);
    const result = await recovered.driver.execute_admission(context.admission_id, port);
    expect(result.stop_reason).toBe('deadline_exceeded'); expect(handle.deliveries).toHaveLength(0);
    expect(Object.values(recovered.journal.state.runs)[0]?.termination_intent?.action).toBe('deadline');
  });

  it('durably records deadline intent when delivery authorization times out and never sends', async () => {
    const handle = new DeliveryHandle();
    const timeoutRunner: KernelTimeoutRunner = async (operation, _timeoutMs, task, timeoutError) => {
      if (operation === 'authorize') throw timeoutError();
      return task();
    };
    const { context, driver } = await setup(handle, undefined,
      () => '2026-07-14T00:00:00.000Z', timeoutRunner);
    const port = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });

    const result = await driver.execute_admission(context.admission_id, port);

    const run = Object.values(context.journal.state.runs)[0]!;
    expect(result.stop_reason).toBe('deadline_exceeded');
    expect(run.termination_intent?.action).toBe('deadline');
    expect(run.state).toBe('failed');
    expect(handle.deliveries).toHaveLength(0);
    expect(context.journal.events.map((event) => event.payload.type)).not.toContain('delivery.dispatched');
  });

  it('times out an in-flight delivery, records uncertainty and observes its late rejection', async () => {
    const handle = new DeliveryHandle(); const release = deferred<void>();
    handle.delivery_gate = release.promise; handle.delivery_error = new Error('late secret transport failure');
    const timeoutRunner: KernelTimeoutRunner = async (operation, _timeoutMs, task, timeoutError) => {
      if ((operation as string) === 'delivery') { void task(); throw timeoutError(); }
      return task();
    };
    const { context, driver } = await setup(handle, undefined,
      () => '2026-07-14T00:00:00.000Z', timeoutRunner);
    const port = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });

    const result = await driver.execute_admission(context.admission_id, port);
    const run = Object.values(context.journal.state.runs)[0]!;
    const delivery = context.journal.state.kernel_deliveries_by_run_id[run.run_id]!;
    expect(result.stop_reason).toBe('command_uncertain');
    expect(run.termination_intent?.action).toBe('deadline');
    expect(delivery).toMatchObject({ state: 'uncertain', reason: 'timeout' });
    release.resolve(); await Promise.resolve(); await Promise.resolve();
  });

  it('applies the same delivery timeout boundary while reconciling after restart', async () => {
    const handle = new DeliveryHandle(); let crash = true;
    const setupResult = await setup(handle, (point) => {
      if (point === 'after_journal_sync:delivery.dispatched' && crash) throw new Error('crash');
    });
    const port = new ScriptedPort({ declaration: READ, committer: setupResult.context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });
    await expect(setupResult.driver.execute_admission(setupResult.context.admission_id, port)).rejects.toThrow('crash');
    crash = false;
    const timeoutRunner: KernelTimeoutRunner = async (operation, _timeoutMs, task, timeoutError) => {
      if ((operation as string) === 'delivery') { void task(); throw timeoutError(); }
      return task();
    };
    const recovered = recoveredDriver(setupResult, undefined, timeoutRunner);

    const result = await recovered.driver.execute_admission(setupResult.context.admission_id, port);
    const run = Object.values(recovered.journal.state.runs)[0]!;
    expect(result.stop_reason).toBe('command_uncertain');
    expect(run.termination_intent?.action).toBe('deadline');
    expect(recovered.journal.state.kernel_deliveries_by_run_id[run.run_id])
      .toMatchObject({ state: 'uncertain', reason: 'timeout' });
  });

  it('persists deadline intent before delivery.uncertain and recovers a crash without completing', async () => {
    const handle = new DeliveryHandle(); let crash = true;
    const timeoutRunner: KernelTimeoutRunner = async (operation, _timeoutMs, task, timeoutError) => {
      if (operation === 'delivery') { void task(); throw timeoutError(); }
      return task();
    };
    const setupResult = await setup(handle, (point) => {
      if (point === 'after_journal_sync:delivery.uncertain' && crash) throw new Error('crash-after-timeout-marker');
    }, () => '2026-07-14T00:00:00.000Z', timeoutRunner);
    const port = new ScriptedPort({ declaration: READ, committer: setupResult.context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });
    await expect(setupResult.driver.execute_admission(setupResult.context.admission_id, port))
      .rejects.toThrow('crash-after-timeout-marker');
    const crashedRun = Object.values(setupResult.context.journal.state.runs)[0]!;
    expect(crashedRun.termination_intent?.action).toBe('deadline');
    crash = false;
    handle.reconcileOutcome = { kind: 'receipt', receipt: { message_id: 'message-1', seq: 3 },
      binding_ref: 'binding-1', request_sha256: handle.request_digest('answer'),
      idempotency_key: handle.request_digest('answer') };
    const recovered = recoveredDriver(setupResult);
    const result = await recovered.driver.execute_admission(setupResult.context.admission_id, port);
    expect(result.stop_reason).toBe('deadline_exceeded');
    expect(Object.values(recovered.journal.state.runs)[0]?.state).toBe('failed');
  });

  it('repairs a legacy durable timeout marker that has no deadline intent before reconcile', async () => {
    const handle = new DeliveryHandle();
    handle.deliverOutcome = { kind: 'uncertain', code: 'timeout' } as never;
    const setupResult = await setup(handle);
    const port = new ScriptedPort({ declaration: READ, committer: setupResult.context.committer, generated: [{
      kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
    }] });
    await expect(setupResult.driver.execute_admission(setupResult.context.admission_id, port))
      .resolves.toMatchObject({ stop_reason: 'command_uncertain' });
    expect(Object.values(setupResult.context.journal.state.runs)[0]?.termination_intent).toBeUndefined();
    handle.reconcileOutcome = { kind: 'receipt', receipt: { message_id: 'message-1', seq: 3 },
      binding_ref: 'binding-1', request_sha256: handle.request_digest('answer'),
      idempotency_key: handle.request_digest('answer') };
    const recovered = recoveredDriver(setupResult);
    const result = await recovered.driver.execute_admission(setupResult.context.admission_id, port);
    const run = Object.values(recovered.journal.state.runs)[0]!;
    expect(result.stop_reason).toBe('deadline_exceeded');
    expect(run.termination_intent?.action).toBe('deadline');
    expect(run.state).toBe('failed');
  });

  for (const point of [
    'after_external_commit', 'after_journal_sync:delivery.receipt_committed',
    'after_delivery_evidence_sync', 'after_delivery_gate', 'after_journal_sync:run.terminal',
  ]) {
    it(`recovers the delivery crash window ${point} without repeating the remote effect`, async () => {
      const handle = new DeliveryHandle(); let crash = true;
      const setupResult = await setup(handle, (seen) => { if (seen === point && crash) throw new Error('crash'); });
      const { context, driver } = setupResult;
      const port = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [{
        kind: 'final_candidate', turn_id: 'ignored', text: 'answer', telemetry: TELEMETRY,
      }] });
      await expect(driver.execute_admission(context.admission_id, port)).rejects.toThrow('crash');
      crash = false; handle.reconcileOutcome = { kind: 'receipt', receipt: { message_id: 'message-1', seq: 3 },
        binding_ref: 'binding-1', request_sha256: handle.request_digest('answer'),
        idempotency_key: handle.request_digest('answer') };
      const recovered = recoveredDriver(setupResult);
      if (point === 'after_journal_sync:run.terminal') {
        await expect(recovered.driver.execute_admission(context.admission_id, port))
          .rejects.toThrow('terminal Objective cannot execute');
      } else {
        const result = await recovered.driver.execute_admission(context.admission_id, port);
        expect(result.stop_reason).toBe('completed');
      }
      expect(handle.deliveries).toHaveLength(1);
    });
  }
});

function deliveryDigest(binding: string, text: string): string {
  return createHash('sha256').update('test-delivery\0').update(binding).update('\0').update(text).digest('hex');
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
