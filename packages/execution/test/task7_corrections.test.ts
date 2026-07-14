import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createEvidenceAttestationAuthority,
  issueEvidenceVerifierHandle,
} from '../src/evidence_authority.js';
import * as evidenceApi from '../src/evidence_authority.js';
import {
  EXECUTION_FORMAT_VERSION,
  progressEvidenceNoveltyKey,
  upcastExecutionEventEnvelopeAfterHashVerification,
  type ProgressEvidenceV1,
} from '../src/model.js';
import {
  createKernelExecutionAuthority,
  issueKernelBlockerProjectionHandle,
  issueKernelProgressFinalizerHandle,
  issueKernelTurnFinishHandle,
  kernelHandleScope,
} from '../src/kernel_authority.js';
import * as kernelApi from '../src/kernel_authority.js';
import { JsonlExecutionJournal, createNodeJournalIo } from '../src/jsonl_journal.js';

const SHA = 'a'.repeat(64);

function root() {
  return createEvidenceAttestationAuthority({
    authority_id: 'organization-verifiers',
    authority_version: 1,
    semantics_sha256: 'b'.repeat(64),
    verifiers: {
      verification: {
        completion_kinds: ['verification_receipt'],
        progress_kinds: ['external_version'],
        resolver_id: 'verification-receipt-resolver',
        resolver_version: 1,
        resolver_semantics_sha256: 'c'.repeat(64),
        resolve_source: () => undefined,
      },
    },
    accepted_history: [],
  });
}

describe('Task 7 authority corrections', () => {
  it('does not expose scoped-handle helpers that return root authorities', () => {
    expect(evidenceApi).not.toHaveProperty('evidenceVerifierHandleSnapshot');
    expect(kernelApi).not.toHaveProperty('kernelHandleAuthority');
  });

  it('issues distinct scoped Kernel handles and rejects a forged Kernel root', () => {
    const kernel = createKernelExecutionAuthority({
      authority_id: 'kernel', authority_version: 1, semantics_sha256: 'e'.repeat(64),
    });
    const turn = issueKernelTurnFinishHandle(kernel);
    const blockers = issueKernelBlockerProjectionHandle(kernel);
    const progress = issueKernelProgressFinalizerHandle(kernel);
    expect(turn).not.toBe(blockers);
    expect(new Set([
      kernelHandleScope(turn, 'turn').authority_fingerprint_sha256,
      kernelHandleScope(blockers, 'blocker').authority_fingerprint_sha256,
      kernelHandleScope(progress, 'progress').authority_fingerprint_sha256,
    ]).size).toBe(3);
    expect(() => issueKernelTurnFinishHandle({} as never)).toThrow('Kernel authority');
    expect(() => JSON.stringify(turn)).toThrow();
  });

  it('issues verifier-scoped opaque handles and rejects forged handles', () => {
    const authority = root();
    const handle = issueEvidenceVerifierHandle(authority, 'verification');
    expect(handle).not.toBe(authority);
    expect(() => issueEvidenceVerifierHandle({} as never, 'verification')).toThrow('authority');
    expect(() => JSON.stringify(handle)).toThrow();
  });

  it.each([
    Object.assign(Object.create(Array.prototype), ['verification_receipt']),
    (() => {
      const values = ['verification_receipt'];
      Object.defineProperty(values, '0', { enumerable: true, get: () => 'verification_receipt' });
      return values;
    })(),
    Object.assign(['verification_receipt'], { [Symbol('hidden')]: true }),
  ])('rejects non-exact nested verifier kind arrays', (completionKinds) => {
    expect(() => createEvidenceAttestationAuthority({
      authority_id: 'organization-verifiers', authority_version: 1,
      semantics_sha256: 'b'.repeat(64), accepted_history: [],
      verifiers: {
        verification: {
          completion_kinds: completionKinds as never,
          progress_kinds: [], resolver_id: 'resolver', resolver_version: 1,
          resolver_semantics_sha256: 'c'.repeat(64), resolve_source: () => undefined,
        },
      },
    })).toThrow();
  });

  it('derives novelty from semantic version rather than caller fingerprint churn', () => {
    const base = {
      version: 1 as const, progress_id: 'progress-1', objective_id: 'objective-1',
      run_id: 'run-1', verifier_id: 'verification', kind: 'external_version' as const,
      external_domain: 'task', external_subject: 'task-1', source_revision: 4,
      fingerprint_domain: 'domain-1', fingerprint_version: 1, fingerprint_sha256: SHA,
      proof_key: 'proof-1',
      source: { event_id: 'event-1', journal_seq: 1, event_family: 'command.receipt_committed', receipt_id: 'receipt-1' },
      authority_fingerprint_sha256: SHA, journal_seq: 2,
    } satisfies ProgressEvidenceV1;
    const churned = {
      ...base, progress_id: 'progress-2', fingerprint_domain: 'domain-2',
      fingerprint_version: 99, fingerprint_sha256: 'd'.repeat(64),
    } satisfies ProgressEvidenceV1;
    expect(progressEvidenceNoveltyKey(churned)).toBe(progressEvidenceNoveltyKey(base));
  });

  it.each([
    'completion.evidence_attested',
    'progress.evidence_attested',
    'turn.progress_finished',
    'turn.finished',
    'completion.blockers_projected',
  ])('rejects format 1.3 records claiming the Task 7 %s family', (type) => {
    expect(() => upcastExecutionEventEnvelopeAfterHashVerification({
      format_version: { major: 1, minor: 3 }, journal_id: 'journal-1', seq: 1,
      event_id: 'event-1', aggregate_id: 'objective-1', causation_id: 'cause-1',
      payload: { type }, previous_hash: null, hash: 'hash-1',
    })).toThrow('format 1.3');
  });

  it('continues to upcast a legal format 1.3 pre-Task-7 family', () => {
    const upcasted = upcastExecutionEventEnvelopeAfterHashVerification({
      format_version: { major: 1, minor: 3 }, journal_id: 'journal-1', seq: 1,
      event_id: 'event-1', aggregate_id: 'objective-1', causation_id: 'cause-1',
      payload: { type: 'objective.admitted' }, previous_hash: null, hash: 'hash-1',
    });
    expect(upcasted.format_version).toEqual(EXECUTION_FORMAT_VERSION);
  });

  it('rejects an array subclass at the JSONL blocker projection boundary before cloning', async () => {
    class StringList extends Array<string> {}
    const directory = await mkdtemp(join(tmpdir(), 'task7-strict-jsonl-'));
    const kernel = createKernelExecutionAuthority({
      authority_id: 'kernel', authority_version: 1, semantics_sha256: 'e'.repeat(64),
    });
    const strictIo = createNodeJournalIo();
    const journal = await JsonlExecutionJournal.open(directory, {
      journal_id: 'journal-1', kernel_authority: kernel,
      io: {
        ...strictIo,
        syncDirectory: async (path) => {
          try { await strictIo.syncDirectory(path); }
          catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EINVAL')) throw error;
          }
        },
      },
    });
    try {
      await expect(journal.projectCompletionBlockers(
        issueKernelBlockerProjectionHandle(kernel),
        {
          event_id: 'blockers-1', objective_id: 'objective-1',
          pending_ids: new StringList('pending-1'), uncertain_ids: [], approval_required_ids: [],
        },
      )).rejects.toThrow('exact dense array');
    } finally {
      await journal.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
