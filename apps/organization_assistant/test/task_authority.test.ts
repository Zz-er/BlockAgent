import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';
import { ExecutionJournal } from '@block-agent/execution/journal.js';
import { managedRequestDigest } from '@block-agent/core/app/managed.js';
import type { ManagedExternalDispatch, ManagedExternalStatus } from '@block-agent/core/app/types.js';
import {
  DurableOrganizationTaskAuthority,
  OrganizationAdmissionAdapter,
  OrganizationAdmissionComposition,
  OrganizationTaskAuthority,
  type OrganizationTaskAuthentication,
} from '../src/task_authority.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))));

async function root() {
  const path = await mkdtemp(join(tmpdir(), 'blockagent-org-authority-'));
  roots.push(path);
  return path;
}

function journal() {
  let next = 0;
  return new ExecutionJournal({ journal_id: 'journal-1', create_id: (kind) => `${kind}-${++next}`, hash_event: (event) => `hash-${event.seq}` });
}

const mutationEnvelope = {
  version: 1 as const, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', call_id: 'call-1',
  attempt: 1, idempotency_key: 'key-1', deadline_at: '2026-07-14T12:00:00.000Z', fence_token: 'epoch-1',
};
const mutationArgs = { operation: 'complete', task_ref: 'opaque-task-a', terminal_state: 'done' } as const;
const mutation: ManagedExternalDispatch = {
  call_id: 'call-1', idempotency_key: 'key-1', request_sha256: managedRequestDigest('organization_assistant.task_mutate', mutationArgs, mutationEnvelope),
  args: mutationArgs, envelope: mutationEnvelope,
};
const auth: OrganizationTaskAuthentication = { organization_id: 'org-a', scope: 'execution-kernel', session_id: 'session-a' };
const evidenceKey = Buffer.alloc(32, 7);

describe('Organization Node admission and task authority', () => {
  test('routes IM, task-event, and scheduled-scan production boundaries through one canonical Objective', async () => {
    const target = journal();
    const composition = new OrganizationAdmissionComposition({
      adapter: new OrganizationAdmissionAdapter({ authority: 'organization-node', organization_id: 'org-a' }),
      port: target,
    });

    await composition.im_trigger({ delivery_dedupe_key: 'im:conv-a:7', object_ref: 'opaque-task-a', source_revision: 7, delivery_binding_ref: 'im-binding-a' });
    await composition.task_event({ delivery_dedupe_key: 'task:event:11', object_ref: 'opaque-task-a', source_revision: 8 });
    await composition.scheduled_scan({ delivery_dedupe_key: 'scan:2026-07-14', object_ref: 'opaque-task-a', source_revision: 9 });

    expect(Object.keys(target.state.objectives)).toHaveLength(1);
    expect(Object.keys(target.state.triggers)).toHaveLength(3);
    expect(target.state.objectives[Object.keys(target.state.objectives)[0]!]!.completion.requirements[0]!.minimum_source_revision).toBe(9);
  });

  test('persists authenticated scoped reservations, immutable receipts, conflicts, cancellation, and recovery', async () => {
    const dir = await root(); let mutations = 0;
    const authority = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z',
      mutate: async () => ({ source_revision: 7, receipt_id: `opaque-receipt-${++mutations}` }),
    });
    const first = await authority.reserve(auth, mutation);
    expect(first).toMatchObject({ kind: 'receipt', receipt: { kind: 'succeeded', call_id: 'call-1' } });
    await expect(authority.reserve(auth, mutation)).resolves.toEqual(first);
    expect(mutations).toBe(1);

    const conflictingEnvelope = { ...mutation.envelope, fence_token: 'epoch-2' };
    await expect(authority.reserve(auth, { ...mutation, request_sha256: managedRequestDigest('organization_assistant.task_mutate', mutation.args, conflictingEnvelope), envelope: conflictingEnvelope }))
      .resolves.toMatchObject({ kind: 'conflict' });
    const cancelledEnvelope = { ...mutation.envelope, call_id: 'call-2', idempotency_key: 'key-2', fence_token: 'epoch-2' };
    const cancelledArgs = { operation: 'cancel', task_ref: 'opaque-task-a', terminal_state: 'cancelled' } as const;
    await expect(authority.reserve(auth, { ...mutation, call_id: 'call-2', idempotency_key: 'key-2', request_sha256: managedRequestDigest('organization_assistant.task_mutate', cancelledArgs, cancelledEnvelope), args: cancelledArgs, envelope: cancelledEnvelope }))
      .resolves.toMatchObject({ kind: 'receipt', receipt: { kind: 'succeeded', result: { terminal_state: 'cancelled' } } });
    await expect(authority.status({ ...auth, scope: 'other-scope' }, { call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256 }))
      .resolves.toMatchObject({ kind: 'not_found' });
    authority.close();

    const reopened = new DurableOrganizationTaskAuthority({ dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => { throw new Error('must not redispatch'); } });
    await expect(reopened.status(auth, { call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256 }))
      .resolves.toEqual(first);
    reopened.close();
  });

  test('fails closed on timeout, malformed remote data, and attestation binding tampering', async () => {
    const dir = await root();
    const service = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, remote_timeout_ms: 5, now: () => '2026-07-14T00:00:00.000Z',
      mutate: async () => await new Promise(() => undefined),
    });
    await expect(service.reserve(auth, mutation)).rejects.toThrow('Organization Node task mutation timed out');
    await expect(service.status(auth, { call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256 }))
      .resolves.toMatchObject({ kind: 'pending' });
    service.close();

    const authority = new OrganizationTaskAuthority({ transport: {
      async mutate() { return { kind: 'receipt', call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256, receipt: { kind: 'succeeded', call_id: mutation.call_id, result: { secret: 'leak', raw_target: 'https://private.example' } } }; },
      async status(_request: ManagedExternalStatus) { throw new Error('unused'); },
    }, evidence_key: evidenceKey });
    await expect(authority.dispatch(mutation)).rejects.toThrow('Organization Node keyed mutation response is malformed');
  });

  test('normalizes remote receipt payloads before Journal-facing outcomes', async () => {
    const dir = await root();
    const service = new DurableOrganizationTaskAuthority({ dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-receipt-a' }) });
    const authority = new OrganizationTaskAuthority({ transport: {
      mutate: (request) => service.reserve(auth, request),
      status: (request) => service.status(auth, request),
    }, evidence_key: evidenceKey });
    const outcome = await authority.dispatch(mutation);
    expect(outcome).toMatchObject({ kind: 'receipt', receipt: { kind: 'succeeded', result: { kind: 'organization_task_terminal', receipt_id: 'opaque-receipt-a' } } });
    expect(JSON.stringify(outcome)).not.toContain('secret');
    expect(JSON.stringify(outcome)).not.toContain('raw_target');
    service.close();
  });

  test('recovers a durable opaque reservation after a crash before the domain callback without redispatching it twice', async () => {
    const dir = await root();
    let mutations = 0;
    const crashed = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z',
      fault_hook: async (point) => { if (point === 'after_reservation') throw new Error('crash after reservation'); },
      mutate: async () => ({ source_revision: 7, receipt_id: `opaque-recovery-${++mutations}` }),
    });
    await expect(crashed.reserve(auth, mutation)).rejects.toThrow('crash after reservation');
    expect(crashed.inspect(auth, mutation.idempotency_key)).toMatchObject({ state: 'pending' });
    crashed.close();

    const recovered = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', owner_id: 'recovery-worker',
      mutate: async () => ({ source_revision: 7, receipt_id: `opaque-recovery-${++mutations}` }),
    });
    await expect(recovered.drain_once()).resolves.toBe(true);
    await expect(recovered.status(auth, {
      call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256,
    })).resolves.toMatchObject({ kind: 'receipt' });
    expect(mutations).toBe(1);
    recovered.close();
  });

  test('uses an expiring claim and domain reconciliation to recover a timed-out callback without concurrent duplicate mutation', async () => {
    const dir = await root(); let now = 0; let started = 0; let reconciled = 0;
    const hanging = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, owner_id: 'worker-a', lease_ms: 5, remote_timeout_ms: 5,
      now: () => new Date(now).toISOString(),
      mutate: async ({ signal }) => {
        started += 1;
        await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
        return { source_revision: 7, receipt_id: 'opaque-never' };
      },
    });
    await expect(hanging.reserve(auth, mutation)).rejects.toThrow('timed out');
    expect(started).toBe(1);
    now = 10;
    const takeover = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, owner_id: 'worker-b', lease_ms: 5, remote_timeout_ms: 5, now: () => new Date(now).toISOString(),
      mutate: async () => { throw new Error('takeover must reconcile before mutating'); },
      reconcile: async () => { reconciled += 1; return { source_revision: 7, receipt_id: 'opaque-takeover' }; },
    });
    await expect(takeover.drain_once()).resolves.toBe(true);
    await expect(takeover.drain_once()).resolves.toBe(false);
    expect(started).toBe(1);
    expect(reconciled).toBe(1);
    hanging.close(); takeover.close();
  });

  test('allows only one concurrent worker to claim and mutate a recovered reservation', async () => {
    const dir = await root();
    const crashed = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z',
      fault_hook: async () => { throw new Error('crash'); }, mutate: async () => ({ source_revision: 7, receipt_id: 'unused' }),
    });
    await expect(crashed.reserve(auth, mutation)).rejects.toThrow('crash');
    crashed.close();
    let mutations = 0;
    const worker = (owner_id: string) => new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, owner_id, now: () => '2026-07-14T00:00:00.000Z',
      mutate: async () => ({ source_revision: 7, receipt_id: `opaque-concurrent-${++mutations}` }),
    });
    const first = worker('worker-first'); const second = worker('worker-second');
    const claimed = await Promise.all([first.drain_once(), second.drain_once()]);
    expect(claimed.filter(Boolean)).toHaveLength(1);
    expect(mutations).toBe(1);
    first.close(); second.close();
  });
});
