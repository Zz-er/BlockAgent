import { describe, expect, test } from 'vitest';
import { ExecutionJournal } from '@block-agent/execution/journal.js';
import type { ManagedExternalDispatch, ManagedExternalStatus } from '@block-agent/core/app/types.js';
import { OrganizationAdmissionAdapter, OrganizationTaskAuthority, OrganizationTaskEvidenceVerifier } from '../src/task_authority.js';

function journal() {
  let next = 0;
  return new ExecutionJournal({
    journal_id: 'journal-1',
    create_id: (kind) => `${kind}-${++next}`,
    hash_event: (event) => `hash-${event.seq}`,
  });
}

const mutation: ManagedExternalDispatch = {
  call_id: 'call-1', idempotency_key: 'key-1', request_sha256: 'a'.repeat(64),
  args: { operation: 'complete', task_ref: 'opaque-task-a', terminal_state: 'done' },
  envelope: {
    version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', call_id: 'call-1',
    attempt: 1, idempotency_key: 'key-1', deadline_at: '2026-07-14T12:00:00.000Z', fence_token: 'fence-1',
  },
};

describe('Organization Node admission and task authority', () => {
  test('normalizes IM, task-event, and scheduled-scan triggers for one business object into one Objective', async () => {
    const target = journal();
    const adapter = new OrganizationAdmissionAdapter({ authority: 'organization-node', organization_id: 'org-a' });

    await Promise.all([
      adapter.admit(target, { source: 'im_trigger', delivery_dedupe_key: 'im:conv-a:7', object_ref: 'opaque-task-a', source_revision: 7, delivery_binding_ref: 'im-binding-a' }),
      adapter.admit(target, { source: 'task_event', delivery_dedupe_key: 'task:event:11', object_ref: 'opaque-task-a', source_revision: 8 }),
      adapter.admit(target, { source: 'scheduled_scan', delivery_dedupe_key: 'scan:2026-07-14', object_ref: 'opaque-task-a', source_revision: 9 }),
    ]);

    expect(Object.keys(target.state.objectives)).toHaveLength(1);
    expect(Object.keys(target.state.triggers)).toHaveLength(3);
    expect(target.state.objectives[Object.keys(target.state.objectives)[0]!]!.subject).toEqual({
      authority: 'organization-node', organization_id: 'org-a', object_type: 'task', object_id: 'opaque-task-a',
    });
    expect(JSON.stringify(target.events)).not.toContain('raw-authority-target');
  });

  test('recovers a remote commit through immutable keyed status without repeating the domain mutation', async () => {
    let mutations = 0;
    const transport = {
      async mutate(request: ManagedExternalDispatch) {
        mutations += 1;
        expect(request.args).toMatchObject({ task_ref: 'opaque-task-a' });
        throw new Error('connection lost after remote commit');
      },
      async status(request: ManagedExternalStatus) {
        return {
          kind: 'receipt' as const,
          call_id: request.call_id,
          idempotency_key: request.idempotency_key,
          request_sha256: request.request_sha256,
          receipt: { kind: 'succeeded' as const, call_id: request.call_id, result: { status: 'done', receipt_id: 'opaque-receipt-a' } },
        };
      },
    };
    const authority = new OrganizationTaskAuthority({ transport });

    await expect(authority.dispatch(mutation)).rejects.toThrow('connection lost after remote commit');
    await expect(authority.status({ call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256 }))
      .resolves.toMatchObject({ kind: 'receipt', receipt: { kind: 'succeeded', call_id: 'call-1' } });
    expect(mutations).toBe(1);
  });

  test('fails closed when Organization Node returns a mismatched keyed receipt', async () => {
    const authority = new OrganizationTaskAuthority({
      transport: {
        async mutate() {
          return {
            kind: 'receipt' as const, call_id: 'other-call', idempotency_key: 'key-1', request_sha256: 'a'.repeat(64),
            receipt: { kind: 'succeeded' as const, call_id: 'other-call', result: { status: 'done' } },
          };
        },
        async status() { throw new Error('unused'); },
      },
    });

    await expect(authority.dispatch(mutation)).rejects.toThrow('Organization Node keyed mutation response binding mismatch');
  });

  test('rejects mutable task objects before they can cross the execution boundary', async () => {
    const authority = new OrganizationTaskAuthority({ transport: { async mutate() { throw new Error('unreachable'); }, async status() { throw new Error('unreachable'); } } });
    await expect(authority.dispatch({ ...mutation, args: { operation: 'update', task_ref: 'opaque-task-a', task: { secret: 'must-not-journal' } } }))
      .rejects.toThrow('Organization Node task mutation must contain only normalized opaque references');
  });

  test('normalizes trusted terminal evidence and rejects a foreign issuer', () => {
    const verifier = new OrganizationTaskEvidenceVerifier({ issuer: 'organization-node' });
    expect(verifier.verify({ issuer: 'organization-node', object_ref: 'opaque-task-a', terminal_state: 'done', source_revision: 7, receipt_id: 'opaque-receipt-a' }))
      .toEqual({ issuer: 'organization-node', object_ref: 'opaque-task-a', terminal_state: 'done', source_revision: 7, receipt_id: 'opaque-receipt-a' });
    expect(() => verifier.verify({ issuer: 'other', object_ref: 'opaque-task-a', terminal_state: 'done', source_revision: 7, receipt_id: 'opaque-receipt-a' }))
      .toThrow('Organization Node task evidence is not trusted');
  });
});
