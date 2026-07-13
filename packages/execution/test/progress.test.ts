import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ObjectiveAdmissionV1 } from '@block-agent/core/runtime/execution_contract.js';
import {
  createEvidenceAttestationAuthority,
  type EvidenceAttestationAuthority,
} from '../src/evidence_authority.js';
import { ExecutionJournal } from '../src/journal.js';
import {
  JsonlExecutionJournal,
  createNodeJournalIo,
  type JournalIo,
} from '../src/jsonl_journal.js';
import { EXECUTION_FORMAT_VERSION, type RunRecord } from '../src/model.js';
import type { ProgressEvidenceKindV1 } from '../src/model.js';
import {
  ProgressTracker,
  type ProgressEvidenceCandidateV1,
} from '../src/progress.js';

const SUBJECT = {
  authority: 'organization-node', organization_id: 'org-1',
  object_type: 'task', object_id: 'task-1',
} as const;
const SHA = 'a'.repeat(64);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const ADMISSION: ObjectiveAdmissionV1 = {
  version: 1,
  delivery_dedupe_key: 'delivery-1',
  canonical_subject: SUBJECT,
  source_revision: 3,
  completion_contract: { version: 1, mode: 'task', requirements: [] },
};

function authority(allowed: readonly ProgressEvidenceKindV1[] = [
  'objective_transition', 'step_transition', 'external_version', 'artifact_ref',
  'verification_receipt', 'required_delivery_receipt',
]): EvidenceAttestationAuthority {
  return createEvidenceAttestationAuthority({
    verifiers: {
      'progress-verifier': { completion_kinds: [], progress_kinds: allowed },
    },
    resolve_source: ({ state, provenance }) => state.event_ids[provenance.event_id] === true
      ? {
        event_id: provenance.event_id,
        journal_seq: provenance.journal_seq,
        receipt_id: provenance.receipt_id,
        objective_id: 'objective-1',
        run_id: 'run-1',
        source_revision: 3,
        fingerprint_sha256: SHA,
      }
      : undefined,
  });
}

function ids() {
  const counters = { objective: 0, trigger: 0, event: 0 };
  return (kind: keyof typeof counters) => `${kind}-${++counters[kind]}`;
}

async function journal(evidenceAuthority = authority(), persist = vi.fn()) {
  const created = ids();
  const value = new ExecutionJournal({
    journal_id: 'journal-1', create_id: created,
    hash_event: (event) => `hash-${event.seq}`,
    evidence_authority: evidenceAuthority,
    persist_event: persist,
  });
  await value.admit(ADMISSION);
  const run: RunRecord = {
    run_id: 'run-1', objective_id: 'objective-1', trigger_id: 'trigger-1',
    state: 'running', authorization_epoch: 0, turn_count: 0, command_count: 0,
    started_at: '2026-07-14T00:00:00.000Z', deadline_at: '2026-07-15T00:00:00.000Z',
    recovery_cursor: 0,
  };
  await value.appendEvent({
    format_version: EXECUTION_FORMAT_VERSION, journal_id: 'journal-1', seq: 2,
    event_id: 'source-event-1', aggregate_id: 'objective-1', causation_id: 'trigger-1',
    payload: { type: 'run.started', run }, previous_hash: 'hash-1',
  });
  return { value, created, persist };
}

function candidate(kind: ProgressEvidenceCandidateV1['kind']): ProgressEvidenceCandidateV1 {
  const common = {
    version: 1 as const,
    progress_id: `progress-${kind}`,
    objective_id: 'objective-1', run_id: 'run-1', verifier_id: 'progress-verifier',
    fingerprint_domain: `progress:${kind}`, fingerprint_version: 1,
    fingerprint_sha256: SHA,
    source: { event_id: 'source-event-1', journal_seq: 2, receipt_id: 'receipt-1' },
  };
  switch (kind) {
    case 'objective_transition':
      return { ...common, kind, from_state: 'accepted', to_state: 'running' };
    case 'step_transition':
      return { ...common, kind, step_id: 'step-1', from_state: 'ready', to_state: 'done' };
    case 'external_version':
      return { ...common, kind, external_domain: 'task', external_subject: 'task-1', source_revision: 3 };
    case 'artifact_ref':
      return { ...common, kind, artifact_ref: 'artifact-1', artifact_revision: 1 };
    case 'verification_receipt':
      return { ...common, kind, receipt_id: 'verification-receipt-1' };
    case 'required_delivery_receipt':
      return { ...common, kind, receipt_id: 'delivery-receipt-1' };
  }
}

describe('durable ProgressTracker', () => {
  it('datasyncs evidence and turn progress and rebuilds both indexes on reopen', async () => {
    const root = await mkdtemp(join(tmpdir(), 'blockagent-progress-'));
    roots.push(root);
    const strict = createNodeJournalIo();
    let datasyncCount = 0;
    const io: JournalIo = {
      ...strict,
      openFile: async (path, flags) => {
        const file = await strict.openFile(path, flags);
        return {
          ...file,
          datasync: async () => { datasyncCount += 1; await file.datasync(); },
        };
      },
      syncDirectory: async (path) => {
        try { await strict.syncDirectory(path); } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EINVAL')) throw error;
        }
      },
    };
    const evidenceAuthority = authority();
    const created = ids();
    const durable = await JsonlExecutionJournal.open(root, {
      journal_id: 'journal-1', create_id: created, io, evidence_authority: evidenceAuthority,
    });
    await durable.admit(ADMISSION);
    const run: RunRecord = {
      run_id: 'run-1', objective_id: 'objective-1', trigger_id: 'trigger-1', state: 'running',
      authorization_epoch: 0, turn_count: 0, command_count: 0,
      started_at: '2026-07-14T00:00:00.000Z', deadline_at: '2026-07-15T00:00:00.000Z', recovery_cursor: 0,
    };
    await durable.append({
      format_version: EXECUTION_FORMAT_VERSION, journal_id: 'journal-1', seq: 2,
      event_id: 'source-event-1', aggregate_id: 'objective-1', causation_id: 'trigger-1',
      payload: { type: 'run.started', run }, previous_hash: durable.state.hash,
    });
    let managedId = 0;
    const tracker = new ProgressTracker({
      journal: durable, authority: evidenceAuthority,
      create_event_id: () => `managed-${++managedId}`,
    });
    const committed = await tracker.attest(candidate('external_version'));
    const finished = await tracker.finish_turn({
      version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1',
      evidence_ids: [committed.progress_id],
    });
    expect(datasyncCount).toBeGreaterThanOrEqual(4);
    await durable.close();

    const reopened = await JsonlExecutionJournal.open(root, {
      journal_id: 'journal-1', create_id: created, io, evidence_authority: evidenceAuthority,
    });
    expect(reopened.state.progress_evidence_by_id[committed.progress_id]).toEqual(committed);
    expect(reopened.state.turn_progress_by_turn_id['turn-1']).toEqual(finished);
    expect(reopened.state.seq).toBe(finished.journal_seq);
    await reopened.close();
  });

  it.each([
    'objective_transition', 'step_transition', 'external_version', 'artifact_ref',
    'verification_receipt', 'required_delivery_receipt',
  ] as const)('commits and replays typed %s progress evidence', async (kind) => {
    const evidenceAuthority = authority();
    const { value, created, persist } = await journal(evidenceAuthority);
    const tracker = new ProgressTracker({
      journal: value, authority: evidenceAuthority, create_event_id: () => created('event'),
    });

    const committed = await tracker.attest(candidate(kind));

    expect(committed.kind).toBe(kind);
    expect(committed.journal_seq).toBe(3);
    expect(value.state.progress_evidence_by_id[committed.progress_id]).toEqual(committed);
    expect(persist).toHaveBeenLastCalledWith(
      expect.objectContaining({ payload: expect.objectContaining({ type: 'progress.evidence_attested' }) }),
      expect.objectContaining({ seq: 3 }),
    );
    const replayed = new ExecutionJournal({
      journal_id: 'journal-1', create_id: created, hash_event: () => 'unused',
      initial_events: value.events, evidence_authority: evidenceAuthority,
    });
    expect(replayed.state.progress_evidence_by_id[committed.progress_id]).toEqual(committed);
  });

  it('uses typed domain-separated novelty across all runs of one Objective', async () => {
    const evidenceAuthority = authority();
    const { value, created } = await journal(evidenceAuthority);
    const tracker = new ProgressTracker({ journal: value, authority: evidenceAuthority, create_event_id: () => created('event') });
    const first = await tracker.attest(candidate('external_version'));
    const duplicate = await tracker.attest({
      ...candidate('external_version'), progress_id: 'progress-duplicate',
    });
    const otherDomain = await tracker.attest({
      ...candidate('external_version'), progress_id: 'progress-other-domain',
      fingerprint_domain: 'progress:other-domain',
    });

    const turn1 = await tracker.finish_turn({
      version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1',
      evidence_ids: [first.progress_id],
    });
    const turn2 = await tracker.finish_turn({
      version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-2',
      evidence_ids: [duplicate.progress_id, otherDomain.progress_id],
    });
    expect(turn1).toMatchObject({ novel_evidence_count: 1, no_progress_streak: 0, stop_reason: null });
    expect(turn2).toMatchObject({ novel_evidence_count: 1, no_progress_streak: 0, stop_reason: null });
  });

  it('stops on exactly the second consecutive finished turn without novel evidence and saturates', async () => {
    const evidenceAuthority = authority();
    const { value, created } = await journal(evidenceAuthority);
    const tracker = new ProgressTracker({ journal: value, authority: evidenceAuthority, create_event_id: () => created('event') });
    const first = await tracker.finish_turn({ version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', evidence_ids: [] });
    const second = await tracker.finish_turn({ version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-2', evidence_ids: [] });
    const third = await tracker.finish_turn({ version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-3', evidence_ids: [] });

    expect(first).toMatchObject({ no_progress_streak: 1, stop_reason: null });
    expect(second).toMatchObject({ no_progress_streak: 2, stop_reason: 'no_progress' });
    expect(third).toMatchObject({ no_progress_streak: 2, stop_reason: null });
    expect(value.state.no_progress_streak_by_run_id['run-1']).toBe(2);
  });

  it('is idempotent for the same finished turn and rejects a changed replay', async () => {
    const evidenceAuthority = authority();
    const { value, created } = await journal(evidenceAuthority);
    const tracker = new ProgressTracker({ journal: value, authority: evidenceAuthority, create_event_id: () => created('event') });
    const input = { version: 1 as const, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', evidence_ids: [] };
    const first = await tracker.finish_turn(input);
    await expect(tracker.finish_turn(input)).resolves.toEqual(first);
    await expect(tracker.finish_turn({ ...input, evidence_ids: ['unknown'] })).rejects.toThrow();
    expect(value.events.filter((event) => event.payload.type === 'turn.progress_finished')).toHaveLength(1);
  });

  it('rejects generic append, forged authority, unallowed verifier kind, and invalid provenance', async () => {
    const evidenceAuthority = authority(['external_version']);
    const { value, created } = await journal(evidenceAuthority);
    const tracker = new ProgressTracker({ journal: value, authority: evidenceAuthority, create_event_id: () => created('event') });
    await expect(tracker.attest(candidate('artifact_ref'))).rejects.toThrow('allowed');
    await expect(tracker.attest({
      ...candidate('external_version'), source: { event_id: 'missing', journal_seq: 2, receipt_id: 'receipt-1' },
    })).rejects.toThrow('source provenance');
    await expect(tracker.attest({
      ...candidate('external_version'), progress_id: 'wrong-source-seq',
      source: { event_id: 'source-event-1', journal_seq: 1, receipt_id: 'receipt-1' },
    })).rejects.toThrow();
    await expect(value.appendAuthoritativeEvidenceEvent(
      {} as EvidenceAttestationAuthority,
      {} as never,
    )).rejects.toThrow('capability');
    await expect(value.appendEvent({
      format_version: EXECUTION_FORMAT_VERSION, journal_id: 'journal-1', seq: 3,
      event_id: 'forged', aggregate_id: 'objective-1', causation_id: 'turn-1',
      payload: { type: 'turn.progress_finished' } as never, previous_hash: 'hash-2',
    })).rejects.toThrow('authoritative append');
  });

  it('rejects replay with a different verifier authority snapshot', async () => {
    const original = authority();
    const { value, created } = await journal(original);
    const tracker = new ProgressTracker({ journal: value, authority: original, create_event_id: () => created('event') });
    await tracker.attest(candidate('external_version'));
    const different = createEvidenceAttestationAuthority({
      verifiers: { other: { completion_kinds: [], progress_kinds: ['external_version'] } },
      resolve_source: () => undefined,
    });
    expect(() => new ExecutionJournal({
      journal_id: 'journal-1', create_id: created, hash_event: () => 'unused',
      initial_events: value.events, evidence_authority: different,
    })).toThrow('authority snapshot');
  });

  it('fails closed for unknown, accessor, symbol, prototype, undefined, cycle, and __proto__ data', async () => {
    const evidenceAuthority = authority();
    const { value, created } = await journal(evidenceAuthority);
    const tracker = new ProgressTracker({ journal: value, authority: evidenceAuthority, create_event_id: () => created('event') });
    const base = candidate('external_version') as unknown as Record<string, unknown>;
    const accessor = { ...base };
    Object.defineProperty(accessor, 'verifier_id', { enumerable: true, get: () => 'progress-verifier' });
    const cycle = { ...base } as Record<string, unknown>; cycle.loop = cycle;
    const proto = Object.assign(Object.create({ inherited: true }), base);
    const cases = [
      { ...base, unknown: true }, { ...base, verifier_id: undefined },
      { ...base, [Symbol('hidden')]: true }, accessor, cycle, proto,
      JSON.parse(JSON.stringify(base).replace('"version":1', '"version":1,"__proto__":{}')),
    ];
    for (const item of cases) await expect(tracker.attest(item as never)).rejects.toThrow();
    expect(value.state.progress_evidence_by_id).toEqual({});
  });
});
