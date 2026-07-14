import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import type {
  BoundDeliveryHandle, DeliveryBindingResolver, DeliveryInvocationOutcomeV1,
  DeliveryReconciliationOutcomeV1, InvocationEnvelopeV1, ObjectiveAdmissionV1,
} from '@block-agent/core/runtime/execution_contract.js';
import { CompletionEvidenceAttestor } from '../src/completion.js';
import { CompletionGate } from '../src/completion.js';
import {
  createEvidenceAttestationAuthority, issueEvidenceVerifierHandle,
} from '../src/evidence_authority.js';
import {
  DeliveryEvidenceAttestor, createDeliveryEvidenceVerifierPolicy,
} from '../src/final_delivery.js';
import { ExecutionKernel } from '../src/kernel.js';
import { ExecutionJournal } from '../src/journal.js';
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
  on_delivery?: () => void;
  request_digest(text: string) { return deliveryDigest(this.binding_ref, text); }
  async deliver(text: string, envelope: InvocationEnvelopeV1) {
    this.deliveries.push({ text, envelope }); this.on_delivery?.(); await this.delivery_gate;
    return this.deliverOutcome.kind === 'receipt' ? { ...this.deliverOutcome,
      request_sha256: this.request_digest(text), idempotency_key: envelope.idempotency_key } : this.deliverOutcome;
  }
  async reconcile(_envelope: InvocationEnvelopeV1) { return this.reconcileOutcome; }
}

async function setup(handle: DeliveryHandle, fault_hook?: (point: string) => void | Promise<void>,
  now: () => string = () => '2026-07-14T00:00:00.000Z') {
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
    limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 },
  });
  return { context, driver, authority, verifier, resolver };
}

function recoveredDriver(
  setupResult: Awaited<ReturnType<typeof setup>>,
  now: () => string = () => '2026-07-14T00:00:00.000Z',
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
    create_id: context.next, now, limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 } }) };
}

describe('safe final delivery', () => {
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
