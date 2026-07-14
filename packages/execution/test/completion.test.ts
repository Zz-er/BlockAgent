import { describe, expect, it } from 'vitest';

import type { CompletionRequirementV1, ObjectiveAdmissionV1 } from '@block-agent/core/runtime/execution_contract.js';
import { CompletionEvidenceAttestor, CompletionGate } from '../src/completion.js';
import { createEvidenceAttestationAuthority, issueEvidenceVerifierHandle } from '../src/evidence_authority.js';
import {
  createKernelExecutionAuthority,
  issueKernelBlockerProjectionHandle,
  issueKernelOutcomeHandle,
  issueKernelTerminalHandle,
} from '../src/kernel_authority.js';
import { ExecutionJournal } from '../src/journal.js';
import { createObservationAppendAuthority, observationAuthoritySnapshot } from '../src/observation_authority.js';
import { EXECUTION_FORMAT_VERSION, type RunRecord } from '../src/model.js';

const SUBJECT = { authority: 'organization-node', organization_id: 'org-1', object_type: 'task', object_id: 'task-1' } as const;
const DECLARATION = { effect: 'read' as const, idempotency: 'intrinsic' as const, reconciliation: 'none' as const };
const SOURCE = { event_id: 'source-command-event', journal_seq: 3, event_family: 'command.receipt_committed', receipt_id: 'source-command-event' } as const;

function verificationRequirement(id = 'verification'): CompletionRequirementV1 {
  return {
    requirement_id: id, kind: 'verification_receipt', subject: SUBJECT,
    minimum_source_revision: 3, trusted_issuers: ['verification'], expected_state: 'confirmed',
  };
}
function ids() {
  const counters = { objective: 0, trigger: 0, event: 0 };
  return (kind: keyof typeof counters) => `${kind}-${++counters[kind]}`;
}

interface SetupOptions {
  readonly mode?: 'reply' | 'task';
  readonly delivery_binding_ref?: string;
  readonly resolved_kind?: 'verification_receipt' | 'delivery_receipt' | 'task_terminal';
  readonly resolved_delivery_binding_ref?: string;
}

async function setup(
  requirements: CompletionRequirementV1[] = [verificationRequirement()],
  options: SetupOptions = {},
) {
  const created = ids();
  const resolvedKind = options.resolved_kind ?? 'verification_receipt';
  const attestedState = resolvedKind === 'delivery_receipt'
    ? { kind: 'delivered' as const, state: 'sent', delivery_binding_ref: options.resolved_delivery_binding_ref ?? options.delivery_binding_ref ?? 'missing-binding' }
    : resolvedKind === 'task_terminal'
      ? { kind: 'task_terminal' as const, state: 'done' }
      : { kind: 'verified' as const, state: 'confirmed', verdict: 'passed' as const };
  const observation = createObservationAppendAuthority({ managed_declarations: { 'verifier.inspect': DECLARATION } });
  const kernel = createKernelExecutionAuthority({ authority_id: 'kernel', authority_version: 1, semantics_sha256: '1'.repeat(64) });
  const evidence = createEvidenceAttestationAuthority({
    authority_id: 'evidence', authority_version: 1, semantics_sha256: '2'.repeat(64), accepted_history: [],
    verifiers: {
      verification: {
        completion_kinds: [resolvedKind], progress_kinds: [],
        resolver_id: 'verification-resolver', resolver_version: 1,
        resolver_semantics_sha256: '3'.repeat(64),
        resolve_source: ({ provenance }) => ({
          version: 1, resolver_id: 'verification-resolver', resolver_version: 1,
          resolver_semantics_sha256: '3'.repeat(64), ...provenance,
          objective_id: 'objective-1', run_id: 'run-1', call_id: 'call-1',
          kind: resolvedKind, subject: SUBJECT, source_revision: 3,
          attested_state: attestedState,
          delivery_binding_ref: options.resolved_delivery_binding_ref ?? options.delivery_binding_ref ?? null,
          fingerprint_sha256: '4'.repeat(64),
          proof_key: 'underlying-proof-1', progress_semantics: null,
        }),
      },
    },
  });
  const journal = new ExecutionJournal({
    journal_id: 'journal-1', create_id: created, hash_event: (event) => `hash-${event.seq}`,
    observation_authority: observation, evidence_authority: evidence, kernel_authority: kernel,
  });
  const admission: ObjectiveAdmissionV1 = {
    version: 1, delivery_dedupe_key: 'delivery-1', canonical_subject: SUBJECT, source_revision: 3,
    completion_contract: {
      version: 1, mode: options.mode ?? 'task', requirements,
      ...(options.delivery_binding_ref === undefined ? {} : { delivery_binding_ref: options.delivery_binding_ref }),
    },
    ...(options.delivery_binding_ref === undefined ? {} : { delivery_binding_ref: options.delivery_binding_ref }),
  };
  await journal.admit(admission);
  const run: RunRecord = {
    run_id: 'run-1', objective_id: 'objective-1', trigger_id: 'trigger-1', state: 'running',
    authorization_epoch: 0, turn_count: 0, command_count: 0,
    started_at: '2026-07-14T00:00:00.000Z', deadline_at: '2026-07-15T00:00:00.000Z', recovery_cursor: 0,
    ...(options.delivery_binding_ref === undefined ? {} : { delivery_binding_ref: options.delivery_binding_ref }),
  };
  const outcome = issueKernelOutcomeHandle(kernel);
  const terminal = issueKernelTerminalHandle(kernel);
  await journal.commitKernelEvent(outcome, 'outcome', {
    event_id: 'run-event', aggregate_id: 'objective-1', causation_id: 'trigger-1',
    payload: { type: 'run.started', run },
  });
  await journal.appendAuthoritativeEvent(observation, {
    format_version: EXECUTION_FORMAT_VERSION, journal_id: 'journal-1', seq: 3,
    event_id: SOURCE.event_id, aggregate_id: 'objective-1', causation_id: 'call-1',
    payload: { type: 'command.receipt_committed', receipt: {
      version: 1, command: { name: 'verifier.inspect', args: {} },
      envelope: {
        version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'source-turn',
        call_id: 'call-1', attempt: 1, idempotency_key: 'source-key',
        deadline_at: '2026-07-15T00:00:00.000Z', fence_token: 'fence-1',
      }, declaration: DECLARATION,
      sanitization: { version: 1, credential_keys: observationAuthoritySnapshot(observation).credential_keys },
      receipt: { kind: 'succeeded', call_id: 'call-1', result: { verified: true } },
    } }, previous_hash: 'hash-2',
  });
  let event = 0;
  const attestor = new CompletionEvidenceAttestor({
    journal, verifier: issueEvidenceVerifierHandle(evidence, 'verification'),
    create_event_id: () => `attestation-${++event}`,
  });
  const blocker = issueKernelBlockerProjectionHandle(kernel);
  return { journal, attestor, blocker, evidence, kernel, outcome, terminal };
}

async function attest(context: Awaited<ReturnType<typeof setup>>, requirementId = 'verification', evidenceId = 'evidence-1') {
  return context.attestor.attest({
    version: 1, evidence_id: evidenceId, objective_id: 'objective-1', run_id: 'run-1',
    requirement_id: requirementId, source: SOURCE,
  });
}

async function clearBlockers(context: Awaited<ReturnType<typeof setup>>, eventId = 'blockers') {
  await context.journal.projectCompletionBlockers(context.blocker, {
    event_id: eventId, objective_id: 'objective-1',
    pending_ids: [], uncertain_ids: [], approval_required_ids: [],
  });
}

describe('durable CompletionGate correction', () => {
  it('rejects an empty completion contract', async () => {
    const context = await setup([]);
    await clearBlockers(context);
    expect(new CompletionGate(context.journal).evaluate('objective-1')).toMatchObject({
      satisfied: false, missing_requirement_ids: [], blocked_by: ['empty_contract'],
    });
  });

  it('requires a delivery receipt in reply mode', async () => {
    const context = await setup([verificationRequirement()], { mode: 'reply' });
    await attest(context);
    await clearBlockers(context);
    expect(new CompletionGate(context.journal).evaluate('objective-1')).toMatchObject({
      satisfied: false, blocked_by: ['required_delivery_receipt_missing'],
    });
  });

  it.each([
    ['pending_ids', 'pending'],
    ['uncertain_ids', 'uncertain'],
    ['approval_required_ids', 'approval_required'],
  ] as const)('blocks completion for authoritative %s', async (field, blockedBy) => {
    const context = await setup();
    await attest(context);
    await context.journal.projectCompletionBlockers(context.blocker, {
      event_id: `blockers-${field}`, objective_id: 'objective-1',
      pending_ids: field === 'pending_ids' ? ['pending-1'] : [],
      uncertain_ids: field === 'uncertain_ids' ? ['uncertain-1'] : [],
      approval_required_ids: field === 'approval_required_ids' ? ['approval-1'] : [],
    });
    expect(new CompletionGate(context.journal).evaluate('objective-1').blocked_by).toEqual([blockedBy]);
  });

  it('fails closed for delivery evidence before wrong binding can be accepted', async () => {
    const delivery: CompletionRequirementV1 = {
      requirement_id: 'delivery', kind: 'delivery_receipt', subject: SUBJECT,
      minimum_source_revision: 3, trusted_issuers: ['verification'], expected_state: 'sent',
    };
    const context = await setup([delivery], {
      mode: 'reply', delivery_binding_ref: 'binding-live',
      resolved_kind: 'delivery_receipt', resolved_delivery_binding_ref: 'binding-wrong',
    });
    await expect(attest(context, 'delivery', 'delivery-evidence'))
      .rejects.toThrow('durable delivery.receipt_committed');
  });

  it('invalidates an older decision cursor and contract fingerprint after new admission', async () => {
    const context = await setup();
    await attest(context);
    await clearBlockers(context);
    const before = new CompletionGate(context.journal).evaluate('objective-1');
    await context.journal.admit({
      version: 1, delivery_dedupe_key: 'delivery-2', canonical_subject: SUBJECT, source_revision: 4,
      completion_contract: { version: 1, mode: 'task', requirements: [verificationRequirement('verification-2')] },
    });
    const after = new CompletionGate(context.journal).evaluate('objective-1');
    expect(after.evaluated_journal_seq).toBeGreaterThan(before.evaluated_journal_seq);
    expect(after.evaluated_journal_hash).not.toBe(before.evaluated_journal_hash);
    expect(after.contract_fingerprint_sha256).not.toBe(before.contract_fingerprint_sha256);
    expect(after).toMatchObject({
      satisfied: false,
      missing_requirement_ids: ['verification-2'],
      blocked_by: ['blocker_authority_unavailable'],
    });
  });

  it('binds a real Journal and reads only current committed evidence/blockers', async () => {
    const context = await setup();
    await attest(context);
    await clearBlockers(context);
    const result = new CompletionGate(context.journal).evaluate('objective-1');
    expect(result).toMatchObject({ satisfied: true, missing_requirement_ids: [], blocked_by: [] });
    expect(result.evaluated_journal_seq).toBe(context.journal.state.seq);
    expect(() => new CompletionGate({ state: context.journal.state } as never)).toThrow('real authoritative');
  });

  it('fails closed when blocker authority is missing or stale at another cursor', async () => {
    const context = await setup();
    await attest(context);
    expect(new CompletionGate(context.journal).evaluate('objective-1').blocked_by).toEqual(['blocker_authority_unavailable']);
    await clearBlockers(context);
    await context.journal.commitTurnFinished(
      (await import('../src/kernel_authority.js')).issueKernelTurnFinishHandle(context.kernel),
      { event_id: 'later', objective_id: 'objective-1', run_id: 'run-1', turn_id: 'later-turn' },
    );
    expect(new CompletionGate(context.journal).evaluate('objective-1').blocked_by).toEqual(['blocker_authority_unavailable']);
  });

  it('rejects run.started and fake receipt provenance', async () => {
    const context = await setup();
    await expect(context.attestor.attest({
      version: 1, evidence_id: 'fake', objective_id: 'objective-1', run_id: 'run-1',
      requirement_id: 'verification',
      source: { event_id: 'run-event', journal_seq: 2, event_family: 'run.started', receipt_id: 'fake' },
    })).rejects.toThrow('command.receipt_committed');
  });

  it('does not let the same underlying proof satisfy two requirements', async () => {
    const context = await setup([verificationRequirement('verification-a'), verificationRequirement('verification-b')]);
    await attest(context, 'verification-a', 'evidence-a');
    await expect(attest(context, 'verification-b', 'evidence-b')).rejects.toThrow('already attests');
  });

  it('fails closed for Task 9/10 receipt families that do not exist yet', async () => {
    const taskRequirement: CompletionRequirementV1 = {
      requirement_id: 'task', kind: 'task_terminal', subject: SUBJECT,
      minimum_source_revision: 3, trusted_issuers: ['verification'], expected_state: 'done',
    };
    const context = await setup([taskRequirement]);
    await expect(context.attestor.attest({
      version: 1, evidence_id: 'task-evidence', objective_id: 'objective-1', run_id: 'run-1',
      requirement_id: 'task', source: SOURCE,
    })).rejects.toThrow();
  });

  it('requires evidence from the current active Run', async () => {
    const context = await setup();
    await attest(context);
    await context.journal.commitKernelTerminal(context.terminal, {
      event_id: 'terminal-run-1', objective_event_id: 'unused-objective-terminal',
      objective_id: 'objective-1', run_id: 'run-1', run_state: 'failed', objective_state: 'failed',
      stop_reason: 'provider_failed', objective_disposition: 'retryable',
      expected_journal_seq: context.journal.state.seq,
      expected_journal_hash: context.journal.state.hash!,
    });
    await context.journal.admit({
      version: 1, delivery_dedupe_key: 'delivery-2', canonical_subject: SUBJECT, source_revision: 4,
      completion_contract: { version: 1, mode: 'task', requirements: [verificationRequirement()] },
    });
    const run2: RunRecord = {
      run_id: 'run-2', objective_id: 'objective-1', trigger_id: 'trigger-2', state: 'running',
      authorization_epoch: 0, turn_count: 0, command_count: 0,
      started_at: '2026-07-14T01:00:00.000Z', deadline_at: '2026-07-15T00:00:00.000Z', recovery_cursor: 0,
    };
    await context.journal.commitKernelEvent(context.outcome, 'outcome', {
      event_id: 'run-2-event', aggregate_id: 'objective-1', causation_id: 'trigger-2',
      payload: { type: 'run.started', run: run2 },
    });
    await clearBlockers(context, 'blockers-run-2');
    expect(new CompletionGate(context.journal).evaluate('objective-1')).toMatchObject({
      satisfied: false, missing_requirement_ids: ['verification'],
    });
  });
});
