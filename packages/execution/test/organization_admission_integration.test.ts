import { describe, expect, test } from 'vitest';
import { OrganizationAdmissionAdapter, OrganizationTaskAuthority } from '@block-agent/app-organization_assistant/task_authority.js';
import type { ManagedExternalDispatch, ManagedExternalStatus } from '@block-agent/core/app/types.js';
import { ExecutionJournal } from '../src/journal.js';

function targetJournal() {
  let id = 0;
  return new ExecutionJournal({ journal_id: 'journal-1', create_id: (kind) => `${kind}-${++id}`, hash_event: (event) => `hash-${event.seq}` });
}

describe('Organization Node execution integration', () => {
  test('admits IM, task-event, and scheduled-scan triggers to one canonical Objective', async () => {
    const journal = targetJournal();
    const adapter = new OrganizationAdmissionAdapter({ authority: 'organization-node', organization_id: 'org-a' });
    await adapter.admit(journal, { source: 'im_trigger', delivery_dedupe_key: 'im-1', object_ref: 'opaque-task-a', source_revision: 1, delivery_binding_ref: 'im-binding-a' });
    await adapter.admit(journal, { source: 'task_event', delivery_dedupe_key: 'task-2', object_ref: 'opaque-task-a', source_revision: 2 });
    await adapter.admit(journal, { source: 'scheduled_scan', delivery_dedupe_key: 'scan-3', object_ref: 'opaque-task-a', source_revision: 3 });
    expect(Object.keys(journal.state.objectives)).toHaveLength(1);
    expect(Object.keys(journal.state.triggers)).toHaveLength(3);
  });

  test('uses immutable status to recover a committed keyed task mutation without redispatch', async () => {
    let dispatches = 0;
    const authority = new OrganizationTaskAuthority({ transport: {
      async mutate() { dispatches += 1; throw new Error('crash after remote commit'); },
      async status(request: ManagedExternalStatus) { return { kind: 'receipt', call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256, receipt: { kind: 'succeeded', call_id: request.call_id, result: { receipt_id: 'opaque-r-1' } } }; },
    } });
    const request: ManagedExternalDispatch = { call_id: 'call-1', idempotency_key: 'key-1', request_sha256: 'a'.repeat(64), args: { operation: 'complete', task_ref: 'opaque-task-a' }, envelope: { version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', call_id: 'call-1', attempt: 1, idempotency_key: 'key-1', deadline_at: '2026-07-14T12:00:00.000Z', fence_token: 'fence-1' } };
    await expect(authority.dispatch(request)).rejects.toThrow('crash after remote commit');
    await expect(authority.status({ call_id: request.call_id, idempotency_key: request.idempotency_key, request_sha256: request.request_sha256 })).resolves.toMatchObject({ kind: 'receipt' });
    expect(dispatches).toBe(1);
  });
});
