import { describe, expect, it, vi } from 'vitest';

import type { ObjectiveAdmissionV1 } from '@block-agent/core/runtime/execution_contract.js';
import {
  createEvidenceAttestationAuthority,
  issueEvidenceVerifierHandle,
  type EvidenceSourceResolutionInputV1,
} from '../src/evidence_authority.js';
import { createKernelExecutionAuthority, issueKernelTurnFinishHandle } from '../src/kernel_authority.js';
import { ExecutionJournal } from '../src/journal.js';
import {
  createObservationAppendAuthority,
  observationAuthoritySnapshot,
} from '../src/observation_authority.js';
import { EXECUTION_FORMAT_VERSION, type ProgressEvidenceKindV1, type RunRecord } from '../src/model.js';
import { ProgressTracker } from '../src/progress.js';

const SUBJECT = { authority: 'organization-node', organization_id: 'org-1', object_type: 'task', object_id: 'task-1' } as const;
const SHA = 'a'.repeat(64);
const ADMISSION: ObjectiveAdmissionV1 = {
  version: 1, delivery_dedupe_key: 'delivery-1', canonical_subject: SUBJECT, source_revision: 3,
  completion_contract: { version: 1, mode: 'task', requirements: [] },
};
const DECLARATION = { effect: 'read' as const, idempotency: 'intrinsic' as const, reconciliation: 'none' as const };

function ids() {
  const counters = { objective: 0, trigger: 0, event: 0 };
  return (kind: keyof typeof counters) => `${kind}-${++counters[kind]}`;
}

function semantics(kind: ProgressEvidenceKindV1) {
  switch (kind) {
    case 'objective_transition': return { from_state: 'accepted', to_state: 'running', transition_revision: 3 };
    case 'step_transition': return { step_id: 'step-1', from_state: 'ready', to_state: 'done', step_revision: 2 };
    case 'external_version': return { external_domain: 'task', external_subject: 'task-1', source_revision: 3 };
    case 'artifact_ref': return { artifact_ref: 'artifact-1', content_sha256: 'b'.repeat(64) };
    case 'verification_receipt':
    case 'required_delivery_receipt': return {};
  }
}

async function setup(kind: ProgressEvidenceKindV1 = 'external_version') {
  const created = ids();
  const observation = createObservationAppendAuthority({ managed_declarations: { 'verifier.inspect': DECLARATION } });
  const kernel = createKernelExecutionAuthority({ authority_id: 'kernel', authority_version: 1, semantics_sha256: 'c'.repeat(64) });
  const source = { event_id: 'source-command-event', journal_seq: 3, event_family: 'command.receipt_committed', receipt_id: 'source-command-event' } as const;
  const evidenceConfig = {
    authority_id: 'evidence', authority_version: 1, semantics_sha256: 'd'.repeat(64), accepted_history: [],
    verifiers: {
      progress: {
        completion_kinds: [],
        progress_kinds: [kind],
        resolver_id: 'progress-resolver', resolver_version: 1,
        resolver_semantics_sha256: 'e'.repeat(64),
        resolve_source: ({ provenance }: EvidenceSourceResolutionInputV1) => ({
          version: 1 as const, resolver_id: 'progress-resolver', resolver_version: 1,
          resolver_semantics_sha256: 'e'.repeat(64),
          ...provenance, objective_id: 'objective-1', run_id: 'run-1', call_id: 'call-1',
          kind, subject: SUBJECT, source_revision: 3, attested_state: null,
          delivery_binding_ref: null, fingerprint_sha256: SHA,
          proof_key: 'proof-1', progress_semantics: semantics(kind),
        }),
      },
    },
  } as const;
  const evidence = createEvidenceAttestationAuthority(evidenceConfig);
  const persist = vi.fn();
  const journal = new ExecutionJournal({
    journal_id: 'journal-1', create_id: created, hash_event: (event) => `hash-${event.seq}`,
    observation_authority: observation, evidence_authority: evidence, kernel_authority: kernel,
    persist_event: persist,
  });
  await journal.admit(ADMISSION);
  const run: RunRecord = {
    run_id: 'run-1', objective_id: 'objective-1', trigger_id: 'trigger-1', state: 'running',
    authorization_epoch: 0, turn_count: 0, command_count: 0,
    started_at: '2026-07-14T00:00:00.000Z', deadline_at: '2026-07-15T00:00:00.000Z', recovery_cursor: 0,
  };
  await journal.appendEvent({
    format_version: EXECUTION_FORMAT_VERSION, journal_id: 'journal-1', seq: 2,
    event_id: 'run-event', aggregate_id: 'objective-1', causation_id: 'trigger-1',
    payload: { type: 'run.started', run }, previous_hash: 'hash-1',
  });
  await journal.appendAuthoritativeEvent(observation, {
    format_version: EXECUTION_FORMAT_VERSION, journal_id: 'journal-1', seq: 3,
    event_id: source.event_id, aggregate_id: 'objective-1', causation_id: 'call-1',
    payload: { type: 'command.receipt_committed', receipt: {
      version: 1, command: { name: 'verifier.inspect', args: {} },
      envelope: {
        version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'source-turn',
        call_id: 'call-1', attempt: 1, idempotency_key: 'source-key',
        deadline_at: '2026-07-15T00:00:00.000Z', fence_token: 'fence-1',
      },
      declaration: DECLARATION,
      sanitization: { version: 1, credential_keys: observationAuthoritySnapshot(observation).credential_keys },
      receipt: { kind: 'succeeded', call_id: 'call-1', result: { verified: true } },
    } }, previous_hash: 'hash-2',
  });
  const verifier = issueEvidenceVerifierHandle(evidence, 'progress');
  let managed = 0;
  const tracker = new ProgressTracker({ journal, verifier, create_event_id: () => `managed-${++managed}` });
  return { journal, tracker, source, evidence, evidenceConfig, kernel, turn: issueKernelTurnFinishHandle(kernel), persist, created, observation };
}

async function finishTurn(
  context: Awaited<ReturnType<typeof setup>>,
  turnId: string,
  evidenceIds: string[] = [],
) {
  await context.journal.commitTurnFinished(context.turn, {
    event_id: `finish-${turnId}`, objective_id: 'objective-1', run_id: 'run-1', turn_id: turnId,
  });
  return context.tracker.finish_turn({
    version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: turnId,
    evidence_ids: evidenceIds,
  });
}

describe('durable ProgressTracker correction', () => {
  it.each([
    'objective_transition', 'step_transition', 'external_version', 'artifact_ref',
    'verification_receipt',
  ] as const)('derives and commits %s semantics from its verifier handle', async (kind) => {
    const context = await setup(kind);
    const committed = await context.tracker.attest({
      version: 1, progress_id: `progress-${kind}`, objective_id: 'objective-1',
      run_id: 'run-1', source: context.source,
    });
    expect(committed.kind).toBe(kind);
    expect(committed.verifier_id).toBe('progress');
    expect(committed.journal_seq).toBe(4);
    expect(context.journal.state.progress_evidence_by_id[committed.progress_id]).toEqual(committed);
  });

  it('fails closed for required delivery progress until its durable receipt family exists', async () => {
    const context = await setup('required_delivery_receipt');
    await expect(context.tracker.attest({
      version: 1, progress_id: 'delivery-progress', objective_id: 'objective-1',
      run_id: 'run-1', source: context.source,
    })).rejects.toThrow('durable delivery.receipt_committed');
  });

  it('rejects run.started plus a fake receipt ID as source provenance', async () => {
    const context = await setup();
    await expect(context.tracker.attest({
      version: 1, progress_id: 'fake', objective_id: 'objective-1', run_id: 'run-1',
      source: { event_id: 'run-event', journal_seq: 2, event_family: 'run.started', receipt_id: 'fake' },
    })).rejects.toThrow('durable command.receipt_committed');
  });

  it('requires a matching durable turn.finished before finish_turn', async () => {
    const context = await setup();
    await expect(context.tracker.finish_turn({
      version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', evidence_ids: [],
    })).rejects.toThrow('durable turn.finished');
  });

  it('persists streak 1, reaches stable threshold 2, and preserves it through replay', async () => {
    const context = await setup();
    const first = await finishTurn(context, 'turn-1');
    expect(first).toMatchObject({ no_progress_streak: 1, stop_reason: null });
    const replay1 = new ExecutionJournal({
      journal_id: 'journal-1', create_id: context.created, hash_event: () => 'unused',
      initial_events: context.journal.events, evidence_authority: context.evidence,
      kernel_authority: context.kernel,
      observation_authority: createObservationAppendAuthority({ managed_declarations: { 'verifier.inspect': DECLARATION } }),
    });
    expect(replay1.state.no_progress_streak_by_run_id['run-1']).toBe(1);

    const second = await finishTurn(context, 'turn-2');
    const thresholdSeq = context.journal.state.no_progress_threshold_seq_by_run_id['run-1'];
    expect(second).toMatchObject({ no_progress_streak: 2, stop_reason: 'no_progress' });
    const third = await finishTurn(context, 'turn-3');
    expect(third).toMatchObject({ no_progress_streak: 2, stop_reason: 'no_progress' });
    expect(context.journal.state.no_progress_threshold_seq_by_run_id['run-1']).toBe(thresholdSeq);
  });

  it('deduplicates semantic external versions despite distinct proof fingerprints', async () => {
    const context = await setup('external_version');
    const first = await context.tracker.attest({ version: 1, progress_id: 'p1', objective_id: 'objective-1', run_id: 'run-1', source: context.source });
    const second = { ...first, progress_id: 'p2', fingerprint_domain: 'changed', fingerprint_version: 99, fingerprint_sha256: 'f'.repeat(64) };
    expect((await finishTurn(context, 'turn-1', [first.progress_id])).novel_evidence_count).toBe(1);
    // Reducer authority normally prevents this forged record; the key itself must remain semantic.
    expect((await import('../src/model.js')).progressEvidenceNoveltyKey(second)).toBe(
      (await import('../src/model.js')).progressEvidenceNoveltyKey(first),
    );
  });

  it('replays historical evidence only when its resolver semantics are explicitly accepted', async () => {
    const context = await setup();
    await context.tracker.attest({ version: 1, progress_id: 'historical', objective_id: 'objective-1', run_id: 'run-1', source: context.source });
    const nextConfig = {
      authority_id: 'evidence', authority_version: 2, semantics_sha256: '9'.repeat(64),
      verifiers: {
        added: {
          completion_kinds: [] as const, progress_kinds: [] as const,
          resolver_id: 'added', resolver_version: 1,
          resolver_semantics_sha256: '8'.repeat(64), resolve_source: () => undefined,
        },
      },
    };
    const accepted = createEvidenceAttestationAuthority({
      ...nextConfig, accepted_history: [{
        authority_id: context.evidenceConfig.authority_id,
        authority_version: context.evidenceConfig.authority_version,
        semantics_sha256: context.evidenceConfig.semantics_sha256,
        verifiers: context.evidenceConfig.verifiers,
      }],
    });
    expect(() => new ExecutionJournal({
      journal_id: 'journal-1', create_id: context.created, hash_event: () => 'unused',
      initial_events: context.journal.events, evidence_authority: accepted,
      kernel_authority: context.kernel, observation_authority: context.observation,
    })).not.toThrow();
    const rejected = createEvidenceAttestationAuthority({ ...nextConfig, accepted_history: [] });
    expect(() => new ExecutionJournal({
      journal_id: 'journal-1', create_id: context.created, hash_event: () => 'unused',
      initial_events: context.journal.events, evidence_authority: rejected,
      kernel_authority: context.kernel, observation_authority: context.observation,
    })).toThrow('explicitly accepted');
  });
});
