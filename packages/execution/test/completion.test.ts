import { describe, expect, it } from 'vitest';

import type { CompletionRequirementV1, ObjectiveAdmissionV1 } from '@block-agent/core/runtime/execution_contract.js';
import {
  CompletionEvidenceAttestor,
  CompletionGate,
  createCompletionStateView,
} from '../src/completion.js';
import {
  createEvidenceAttestationAuthority,
  type EvidenceAttestationAuthority,
} from '../src/evidence_authority.js';
import { ExecutionJournal } from '../src/journal.js';
import { EXECUTION_FORMAT_VERSION, type RunRecord } from '../src/model.js';

const SUBJECT = { authority: 'organization-node', organization_id: 'org-1', object_type: 'task', object_id: 'task-1' } as const;
const SHA = 'b'.repeat(64);

function requirement(kind: CompletionRequirementV1['kind']): CompletionRequirementV1 {
  return {
    requirement_id: `required-${kind}`, kind, subject: SUBJECT,
    minimum_source_revision: 3, trusted_issuers: [`${kind}-verifier`],
    expected_state: kind === 'task_terminal' ? 'done' : 'confirmed',
  };
}

function authority(): EvidenceAttestationAuthority {
  return createEvidenceAttestationAuthority({
    verifiers: Object.fromEntries(([
      'delivery_receipt', 'task_terminal', 'verification_receipt',
    ] as const).map((kind) => [
      `${kind}-verifier`, { completion_kinds: [kind], progress_kinds: [] },
    ])),
    resolve_source: ({ state, provenance }) => state.event_ids[provenance.event_id] === true
      ? { ...provenance, objective_id: 'objective-1', run_id: 'run-1', source_revision: 3, fingerprint_sha256: SHA }
      : undefined,
  });
}

function ids() {
  const counters = { objective: 0, trigger: 0, event: 0 };
  return (kind: keyof typeof counters) => `${kind}-${++counters[kind]}`;
}

async function setup(mode: 'reply' | 'task', requirements: CompletionRequirementV1[]) {
  const evidenceAuthority = authority();
  const created = ids();
  const admission: ObjectiveAdmissionV1 = {
    version: 1, delivery_dedupe_key: 'delivery-1', canonical_subject: SUBJECT, source_revision: 3,
    completion_contract: { version: 1, mode, requirements },
  };
  const journal = new ExecutionJournal({
    journal_id: 'journal-1', create_id: created, hash_event: (event) => `hash-${event.seq}`,
    evidence_authority: evidenceAuthority,
  });
  await journal.admit(admission);
  const run: RunRecord = {
    run_id: 'run-1', objective_id: 'objective-1', trigger_id: 'trigger-1', state: 'running',
    authorization_epoch: 0, turn_count: 0, command_count: 0,
    started_at: '2026-07-14T00:00:00.000Z', deadline_at: '2026-07-15T00:00:00.000Z', recovery_cursor: 0,
  };
  await journal.appendEvent({
    format_version: EXECUTION_FORMAT_VERSION, journal_id: 'journal-1', seq: 2,
    event_id: 'source-event-1', aggregate_id: 'objective-1', causation_id: 'trigger-1',
    payload: { type: 'run.started', run }, previous_hash: 'hash-1',
  });
  const attestor = new CompletionEvidenceAttestor({ journal, authority: evidenceAuthority, create_event_id: () => created('event') });
  return { journal, attestor };
}

function candidate(requirement: CompletionRequirementV1) {
  const state = requirement.kind === 'delivery_receipt'
    ? { kind: 'delivered' as const, state: 'confirmed', delivery_binding_ref: 'delivery-1' }
    : requirement.kind === 'task_terminal'
      ? { kind: 'task_terminal' as const, state: 'done' }
      : { kind: 'verified' as const, state: 'confirmed', verdict: 'passed' as const };
  return {
    version: 1 as const,
    evidence_id: `evidence-${requirement.kind}`,
    objective_id: 'objective-1', run_id: 'run-1', call_id: `call-${requirement.kind}`,
    requirement_id: requirement.requirement_id, kind: requirement.kind, subject: SUBJECT,
    source_revision: 3, verifier_id: `${requirement.kind}-verifier`,
    fingerprint_domain: `completion:${requirement.kind}`, fingerprint_version: 1,
    fingerprint_sha256: SHA, attested_state: state,
    source: { event_id: 'source-event-1', journal_seq: 2, receipt_id: 'receipt-1' },
  };
}

describe('durable CompletionGate', () => {
  it('reads committed attestations and authoritative blockers from a live state view', async () => {
    const requirements = [requirement('task_terminal'), requirement('verification_receipt')];
    const { journal, attestor } = await setup('task', requirements);
    await Promise.all(requirements.map((entry) => attestor.attest(candidate(entry))));
    const view = createCompletionStateView({
      read_state: () => journal.state,
      read_blockers: () => ({ version: 1, pending_ids: [], uncertain_ids: [], approval_required_ids: [] }),
    });

    const result = new CompletionGate(view).evaluate('objective-1');

    expect(result).toMatchObject({
      version: 1, satisfied: true, mode: 'task', missing_requirement_ids: [], blocked_by: [],
      evaluated_journal_seq: journal.state.seq, evaluated_journal_hash: journal.state.hash,
    });
    expect(result.contract_fingerprint_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(result)).toBe(true);
  });

  it.each([
    ['cross objective', { objective_id: 'objective-2' }],
    ['wrong subject', { subject: { ...SUBJECT, object_id: 'other' } }],
    ['stale revision', { source_revision: 2 }],
    ['wrong requirement', { requirement_id: 'other' }],
    ['wrong verifier', { verifier_id: 'verification_receipt-verifier' }],
    ['wrong state', { attested_state: { kind: 'task_terminal', state: 'failed' } }],
  ])('does not satisfy a requirement with %s', async (_name, override) => {
    const req = requirement('task_terminal');
    const { journal, attestor } = await setup('task', [req]);
    await expect(attestor.attest({ ...candidate(req), ...override } as never)).rejects.toThrow();
    const view = createCompletionStateView({
      read_state: () => journal.state,
      read_blockers: () => ({ version: 1, pending_ids: [], uncertain_ids: [], approval_required_ids: [] }),
    });
    expect(new CompletionGate(view).evaluate('objective-1').satisfied).toBe(false);
  });

  it('fails closed for absent blocker authority and stable-orders blocker IDs', async () => {
    const req = requirement('task_terminal');
    const { journal, attestor } = await setup('task', [req]);
    await attestor.attest(candidate(req));
    const missing = createCompletionStateView({ read_state: () => journal.state, read_blockers: () => undefined });
    expect(new CompletionGate(missing).evaluate('objective-1')).toMatchObject({
      satisfied: false, blocked_by: ['blocker_authority_unavailable'],
    });
    const blocked = createCompletionStateView({
      read_state: () => journal.state,
      read_blockers: () => ({
        version: 1, pending_ids: ['p-2', 'p-1'], uncertain_ids: ['u-1'], approval_required_ids: ['a-1'],
      }),
    });
    expect(new CompletionGate(blocked).evaluate('objective-1').blocked_by).toEqual([
      'pending', 'uncertain', 'approval_required',
    ]);
  });

  it('requires nonempty contracts and a delivery requirement for reply mode', async () => {
    const empty = await setup('task', []);
    const emptyView = createCompletionStateView({
      read_state: () => empty.journal.state,
      read_blockers: () => ({ version: 1, pending_ids: [], uncertain_ids: [], approval_required_ids: [] }),
    });
    expect(new CompletionGate(emptyView).evaluate('objective-1')).toMatchObject({
      satisfied: false, blocked_by: ['empty_contract'],
    });

    const taskRequirement = requirement('task_terminal');
    const reply = await setup('reply', [taskRequirement]);
    await reply.attestor.attest(candidate(taskRequirement));
    const replyView = createCompletionStateView({
      read_state: () => reply.journal.state,
      read_blockers: () => ({ version: 1, pending_ids: [], uncertain_ids: [], approval_required_ids: [] }),
    });
    expect(new CompletionGate(replyView).evaluate('objective-1')).toMatchObject({
      satisfied: false, blocked_by: ['required_delivery_receipt_missing'],
    });
  });

  it('uses each evidence once and evaluates the current live contract at its cursor', async () => {
    const first = requirement('task_terminal');
    const { journal, attestor } = await setup('task', [first]);
    await attestor.attest(candidate(first));
    const view = createCompletionStateView({
      read_state: () => journal.state,
      read_blockers: () => ({ version: 1, pending_ids: [], uncertain_ids: [], approval_required_ids: [] }),
    });
    const gate = new CompletionGate(view);
    const before = gate.evaluate('objective-1');
    expect(before.satisfied).toBe(true);

    const second = requirement('verification_receipt');
    await journal.admit({
      version: 1, delivery_dedupe_key: 'delivery-2', canonical_subject: SUBJECT, source_revision: 4,
      completion_contract: { version: 1, mode: 'task', requirements: [first, second] },
    });
    const after = gate.evaluate('objective-1');
    expect(after).toMatchObject({ satisfied: false, missing_requirement_ids: [second.requirement_id] });
    expect(after.evaluated_journal_seq).toBeGreaterThan(before.evaluated_journal_seq);
    expect(after.contract_fingerprint_sha256).not.toBe(before.contract_fingerprint_sha256);
  });

  it('cannot convert arbitrary command/observation data or plain authority-shaped objects', async () => {
    const req = requirement('task_terminal');
    const { journal } = await setup('task', [req]);
    expect(journal.state.completion_evidence_by_id).toEqual({});
    await expect(journal.appendAuthoritativeEvidenceEvent(
      { verifiers: { 'task_terminal-verifier': ['task_terminal'] } } as never,
      {} as never,
    )).rejects.toThrow('capability');
  });

  it('rejects non-exact completion candidates before authoritative append', async () => {
    const req = requirement('task_terminal');
    const { journal, attestor } = await setup('task', [req]);
    const base = candidate(req) as unknown as Record<string, unknown>;
    const accessor = { ...base };
    Object.defineProperty(accessor, 'verifier_id', {
      enumerable: true, get: () => 'task_terminal-verifier',
    });
    const cycle = { ...base } as Record<string, unknown>; cycle.loop = cycle;
    const values = [
      { ...base, unknown: true }, { ...base, verifier_id: undefined },
      { ...base, [Symbol('hidden')]: true }, accessor, cycle,
      Object.assign(Object.create({ inherited: true }), base),
    ];
    for (const value of values) await expect(attestor.attest(value as never)).rejects.toThrow();
    expect(journal.state.completion_evidence_by_id).toEqual({});
  });
});
