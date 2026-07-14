import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, test } from 'vitest';
import { ExecutionJournal } from '@block-agent/execution/journal.js';
import { managedRequestDigest } from '@block-agent/core/app/managed.js';
import type { ManagedExternalDispatch, ManagedExternalStatus } from '@block-agent/core/app/types.js';
import {
  DurableOrganizationTaskAuthority,
  OrganizationAdmissionAdapter,
  OrganizationAdmissionComposition,
  OrganizationTaskAuthority,
  createOrganizationTaskNodeComposition,
  createOrganizationTaskNodeCompositionFromEnv,
  createOrganizationTaskHttpHandler,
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
const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: new (path: string) => { exec(sql: string): void; prepare(sql: string): { run(...values: unknown[]): void; get(): unknown }; close(): void } };

describe('Organization Node admission and task authority', () => {
  test('routes IM, task-event, and scheduled-scan production boundaries through one canonical Objective', async () => {
    const target = journal();
    const composition = new OrganizationAdmissionComposition({
      adapter: new OrganizationAdmissionAdapter({ authority: 'organization-node', organization_id: 'org-a' }),
      port: target,
    });

    await composition.im_trigger({ delivery_dedupe_key: 'im:conv-a:7', object_ref: 'opaque-task-a', source_revision: 7, delivery_binding_ref: 'org-delivery:im-binding-a' });
    await composition.task_event({ delivery_dedupe_key: 'task:event:11', object_ref: 'opaque-task-a', source_revision: 8 });
    await composition.scheduled_scan({ delivery_dedupe_key: 'scan:2026-07-14', object_ref: 'opaque-task-a', source_revision: 9 });

    expect(Object.keys(target.state.objectives)).toHaveLength(1);
    expect(Object.keys(target.state.triggers)).toHaveLength(3);
    expect(target.state.objectives[Object.keys(target.state.objectives)[0]!]!.completion.requirements[0]!.minimum_source_revision).toBe(9);
  });

  test('rejects revision zero so an admitted completion contract never has a zero minimum revision', async () => {
    const adapter = new OrganizationAdmissionAdapter({ authority: 'organization-node', organization_id: 'org-a' });
    await expect(adapter.admit(journal(), { source: 'task_event', delivery_dedupe_key: 'event-zero', object_ref: 'opaque-task-a', source_revision: 0 }))
      .rejects.toThrow('source_revision');
  });

  test('validates recovery polling before opening a durable authority database', async () => {
    const dir = await root();
    const env = {
      ORGANIZATION_NODE_TASK_AUTHORITY_ENABLED: '1', ORGANIZATION_NODE_EVIDENCE_KEY: evidenceKey.toString('base64'),
      ORGANIZATION_NODE_TASK_AUTH_TOKEN: 'route-token', ORGANIZATION_NODE_TASK_MUTATOR_TOKEN: 'mutator-token',
      ORGANIZATION_NODE_TASK_ORGANIZATION_ID: 'org-a', ORGANIZATION_NODE_TASK_SCOPE: 'kernel',
      ORGANIZATION_NODE_TASK_MUTATOR_URL: 'http://127.0.0.1/mutate', ORGANIZATION_NODE_TASK_RECONCILER_URL: 'http://127.0.0.1/reconcile',
      ORGANIZATION_NODE_TASK_RECOVERY_POLL_MS: '0',
    };
    expect(() => createOrganizationTaskNodeCompositionFromEnv({ env, dir })).toThrow('RECOVERY_POLL_MS');
    const recovered = new DurableOrganizationTaskAuthority({ dir, evidence_key: evidenceKey, mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-reopened' }) });
    recovered.close();
  });

  test('closes its SQLite handle when schema setup rejects so the malformed database can be removed and reopened', async () => {
    const dir = await root();
    const path = join(dir, 'organization-task-authority-v1.db');
    const malformed = new DatabaseSync(path);
    malformed.exec('CREATE VIEW organization_task_mutations_v1 AS SELECT \'malformed\' AS organization_id;');
    malformed.close();

    expect(() => new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey,
      mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-never-created' }),
    })).toThrow();
    await expect(rm(path, { force: true })).resolves.toBeUndefined();

    const reopened = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey,
      mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-reopened-after-schema-failure' }),
    });
    reopened.close();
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
      mutate: async ({ signal }) => await new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })),
    });
    await expect(service.reserve(auth, mutation)).rejects.toThrow('Organization Node task mutation timed out');
    await expect(service.status(auth, { call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256 }))
      .resolves.toMatchObject({ kind: 'pending' });
    await service.abort_and_wait_for_quiescence();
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

  test.each([
    ['add', 'open', 'organization_task_nonterminal'],
    ['assign', 'assigned', 'organization_task_nonterminal'],
    ['update', 'updated', 'organization_task_nonterminal'],
    ['complete', 'done', 'organization_task_terminal'],
    ['cancel', 'cancelled', 'organization_task_terminal'],
  ] as const)('classifies %s as the correct durable Organization authority outcome', async (operation, terminal_state, kind) => {
    const dir = await root();
    const args = { operation, task_ref: 'opaque-task-a', terminal_state };
    const envelope = { ...mutation.envelope, call_id: `call-${operation}`, idempotency_key: `key-${operation}` };
    const request: ManagedExternalDispatch = { call_id: envelope.call_id, idempotency_key: envelope.idempotency_key, args, envelope, request_sha256: managedRequestDigest('organization_assistant.task_mutate', args, envelope) };
    const service = new DurableOrganizationTaskAuthority({ dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => ({ source_revision: 7, receipt_id: `opaque-${operation}` }) });
    const authority = new OrganizationTaskAuthority({ transport: { mutate: (value) => service.reserve(auth, value), status: (value) => service.status(auth, value) }, evidence_key: evidenceKey });
    const outcome = await authority.dispatch(request);
    expect(outcome).toMatchObject({ kind: 'receipt', receipt: { kind: 'succeeded', result: { kind } } });
    if (kind === 'organization_task_nonterminal') expect(JSON.stringify(outcome)).not.toContain('organization_task_terminal');
    else expect(JSON.stringify(outcome)).toContain('organization_task_terminal');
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

  test('takes over a claim that crashed before invocation and performs the untouched mutation without reconciliation', async () => {
    const dir = await root(); let mutations = 0;
    const crashed = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z',
      fault_hook: async (point) => { if (point === 'after_claim_before_invoke') throw new Error('crash before invoke'); },
      mutate: async () => ({ source_revision: 7, receipt_id: `opaque-claim-${++mutations}` }),
    });
    await expect(crashed.reserve(auth, mutation)).rejects.toThrow('crash before invoke');
    crashed.close();
    const recovered = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:01.000Z', owner_id: 'takeover-worker',
      mutate: async () => ({ source_revision: 7, receipt_id: `opaque-claim-${++mutations}` }),
    });
    await expect(recovered.drain_once()).resolves.toBe(true);
    expect(mutations).toBe(1);
    await expect(recovered.status(auth, { call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256 })).resolves.toMatchObject({ kind: 'receipt' });
    recovered.close();
  });

  test('reconciles a possibly committed mutation after its live deadline but within its durable recovery window', async () => {
    const dir = await root();
    const beforeDeadline = '2026-07-14T11:59:00.000Z';
    const crashed = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => beforeDeadline,
      fault_hook: async (point) => { if (point === 'after_invocation_started') throw new Error('crash during invocation'); },
      mutate: async () => ({ source_revision: 7, receipt_id: 'unused' }),
    });
    await expect(crashed.reserve(auth, mutation)).rejects.toThrow('crash during invocation');
    crashed.close();
    let reconciled = 0;
    const recovered = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T12:01:00.000Z',
      mutate: async () => { throw new Error('possibly committed mutation must reconcile first'); },
      reconcile: async () => { reconciled += 1; return { source_revision: 7, receipt_id: 'opaque-after-deadline' }; },
    });
    await expect(recovered.drain_once()).resolves.toBe(true);
    expect(reconciled).toBe(1);
    await expect(recovered.status(auth, { call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256 })).resolves.toMatchObject({ kind: 'receipt' });
    recovered.close();
  });

  test('fails closed after the durable recovery window instead of retrying a possibly committed mutation', async () => {
    const dir = await root();
    const crashed = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T11:59:00.000Z',
      fault_hook: async (point) => { if (point === 'after_invocation_started') throw new Error('crash during invocation'); },
      mutate: async () => ({ source_revision: 7, receipt_id: 'unused' }),
    });
    await expect(crashed.reserve(auth, mutation)).rejects.toThrow('crash during invocation');
    crashed.close();
    let reconciled = 0;
    const expired = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T12:20:00.000Z',
      mutate: async () => { throw new Error('expired recovery must never mutate'); },
      reconcile: async () => { reconciled += 1; return { source_revision: 7, receipt_id: 'must-not-reconcile' }; },
    });
    await expect(expired.drain_once()).resolves.toBe(true);
    expect(reconciled).toBe(0);
    await expect(expired.status(auth, { call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256 }))
      .resolves.toMatchObject({ kind: 'receipt', receipt: { kind: 'rejected', error: 'Organization Node task mutation recovery deadline exceeded' } });
    expired.close();
  });

  test('classifies nonterminal update/open mutations without trusted terminal evidence', async () => {
    const dir = await root();
    const service = new DurableOrganizationTaskAuthority({ dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-update' }) });
    const nonterminalArgs = { operation: 'update', task_ref: 'opaque-task-a', terminal_state: 'updated' } as const;
    const nonterminalEnvelope = { ...mutation.envelope, call_id: 'call-update', idempotency_key: 'key-update' };
    const nonterminal: ManagedExternalDispatch = { call_id: nonterminalEnvelope.call_id, idempotency_key: nonterminalEnvelope.idempotency_key, args: nonterminalArgs, envelope: nonterminalEnvelope, request_sha256: managedRequestDigest('organization_assistant.task_mutate', nonterminalArgs, nonterminalEnvelope) };
    await expect(service.reserve(auth, nonterminal)).resolves.toMatchObject({ kind: 'receipt', receipt: { kind: 'succeeded', result: { operation: 'update' } } });
    service.close();
  });

  test('upgrades a 347544e pending row with no request envelope into a stable fail-closed receipt', async () => {
    const dir = await root(); const path = join(dir, 'organization-task-authority-v1.db');
    const legacy = new DatabaseSync(path);
    legacy.exec(`CREATE TABLE organization_task_mutations_v1 (
      organization_id TEXT NOT NULL, scope TEXT NOT NULL, idempotency_key TEXT NOT NULL,
      call_id TEXT NOT NULL, request_sha256 TEXT NOT NULL, binding_sha256 TEXT NOT NULL,
      state TEXT NOT NULL, receipt_json TEXT,
      PRIMARY KEY(organization_id,scope,idempotency_key)
    ) STRICT;`);
    legacy.prepare(`INSERT INTO organization_task_mutations_v1(organization_id,scope,idempotency_key,call_id,request_sha256,binding_sha256,state) VALUES(?,?,?,?,?,?,?)`)
      .run(auth.organization_id, auth.scope, mutation.idempotency_key, mutation.call_id, mutation.request_sha256, 'a'.repeat(64), 'pending');
    legacy.close();
    const upgraded = new DurableOrganizationTaskAuthority({ dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => { throw new Error('legacy pending must not mutate'); } });
    await expect(upgraded.status(auth, { call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256 }))
      .resolves.toMatchObject({ kind: 'receipt', receipt: { kind: 'rejected', error: 'Organization Node legacy pending mutation cannot be recovered' } });
    upgraded.close();
  });

  test('upgrades a 5b24e13 attempted pending row into reconcile-first recovery without redispatch', async () => {
    const dir = await root(); const path = join(dir, 'organization-task-authority-v1.db');
    const seeded = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z',
      fault_hook: async (point) => { if (point === 'after_reservation') throw new Error('seed pending row'); },
      mutate: async () => ({ source_revision: 7, receipt_id: 'unused' }),
    });
    await expect(seeded.reserve(auth, mutation)).rejects.toThrow('seed pending row');
    seeded.close();
    const current = new DatabaseSync(path);
    const row = current.prepare(`SELECT organization_id,scope,idempotency_key,call_id,request_sha256,binding_sha256,request_json FROM organization_task_mutations_v1`).get() as Record<string, unknown>;
    current.exec('DROP TABLE organization_task_mutations_v1; CREATE TABLE organization_task_mutations_v1 (organization_id TEXT NOT NULL, scope TEXT NOT NULL, idempotency_key TEXT NOT NULL, call_id TEXT NOT NULL, request_sha256 TEXT NOT NULL, binding_sha256 TEXT NOT NULL, request_json TEXT NOT NULL, attempt_count INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, receipt_json TEXT, claim_owner TEXT, claim_until_ms INTEGER, PRIMARY KEY(organization_id,scope,idempotency_key)) STRICT;');
    current.prepare(`INSERT INTO organization_task_mutations_v1(organization_id,scope,idempotency_key,call_id,request_sha256,binding_sha256,request_json,attempt_count,state) VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(row.organization_id, row.scope, row.idempotency_key, row.call_id, row.request_sha256, row.binding_sha256, row.request_json, 1, 'pending');
    current.close();
    let mutations = 0; let reconciled = 0;
    const upgraded = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z',
      mutate: async () => { mutations += 1; return { source_revision: 7, receipt_id: 'must-not-mutate' }; },
      reconcile: async () => { reconciled += 1; return { source_revision: 7, receipt_id: 'opaque-legacy-reconciled' }; },
    });
    await expect(upgraded.drain_once()).resolves.toBe(true);
    expect(mutations).toBe(0); expect(reconciled).toBe(1);
    await expect(upgraded.status(auth, { call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256 })).resolves.toMatchObject({ kind: 'receipt' });
    upgraded.close();
  });

  test('HTTP handler bounds hung authentication and bodies while mapping authenticated organization scope', async () => {
    const dir = await root();
    const authority = new DurableOrganizationTaskAuthority({ dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z', mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-http' }) });
    const handler = createOrganizationTaskHttpHandler({
      authority, authentication_timeout_ms: 5, body_timeout_ms: 5, max_body_bytes: 16 * 1024,
      authenticate: async (request) => {
        if (request.headers.authorization === 'Bearer hang') return await new Promise<OrganizationTaskAuthentication>(() => undefined);
        if (request.headers.authorization === 'Bearer other') return { organization_id: 'org-b', scope: 'execution-kernel', session_id: 'session-b' };
        return request.headers.authorization === 'Bearer good' ? auth : undefined;
      },
    });
    const server = createServer((request, response) => void handler(request, response));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const reserveUrl = `${base}/api/org/v1/agent-svc/tasks/keyed-mutations/reserve`;
    const statusUrl = `${base}/api/org/v1/agent-svc/tasks/keyed-mutations/status?call_id=${mutation.call_id}&idempotency_key=${mutation.idempotency_key}&request_sha256=${mutation.request_sha256}`;
    await expect(fetch(statusUrl, { headers: { authorization: 'Bearer hang' } }).then((response) => response.status)).resolves.toBe(401);
    await expect(fetch(reserveUrl, { method: 'POST', headers: { authorization: 'Bearer good', 'content-type': 'application/json' }, body: JSON.stringify(mutation) }).then((response) => response.status)).resolves.toBe(200);
    await expect(fetch(statusUrl, { headers: { authorization: 'Bearer other' } }).then(async (response) => ({ status: response.status, body: await response.json() }))).resolves.toEqual({ status: 200, body: { kind: 'not_found', call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256 } });
    await expect(fetch(reserveUrl, { method: 'POST', headers: { authorization: 'Bearer good', 'content-type': 'application/json' }, body: 'x'.repeat(20 * 1024) }).then((response) => response.status)).resolves.toBe(413);
    const slowStatus = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(reserveUrl, { method: 'POST', headers: { authorization: 'Bearer good', 'content-type': 'application/json' } }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
      request.once('error', reject); request.write('{'); setTimeout(() => request.destroy(), 25);
    });
    expect(slowStatus).toBe(408);
    await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
    authority.close();
  });

  test('waits for an aborted in-flight recovery callback before shutdown exposes a quiescent authority', async () => {
    const dir = await root();
    const crashed = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z',
      fault_hook: async (point) => { if (point === 'after_reservation') throw new Error('seed recovery'); },
      mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-never' }),
    });
    await expect(crashed.reserve(auth, mutation)).rejects.toThrow('seed recovery');
    crashed.close();

    let begin!: () => void; const began = new Promise<void>((resolve) => { begin = resolve; });
    let release!: () => void; const held = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0; let aborted = false;
    const authority = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, remote_timeout_ms: 10, now: () => '2026-07-14T00:00:00.000Z',
      mutate: async ({ signal }) => {
        signal.addEventListener('abort', () => { aborted = true; }, { once: true });
        begin();
        await held;
        calls += 1;
        return { source_revision: 7, receipt_id: 'opaque-after-shutdown' };
      },
    });
    const composition = createOrganizationTaskNodeComposition({
      authority, recovery_poll_ms: 1_000, authenticate: async () => auth,
    });
    await began;

    let closed = false;
    const closing = composition.close().then(() => { closed = true; });
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(aborted).toBe(true);
      expect(closed).toBe(false);
    } finally {
      release();
      await closing;
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      expect(calls).toBe(1);
      authority.close();
    }
  });

  test('fences a foreground claim during close and recovers its durable reservation after reopening', async () => {
    const dir = await root();
    let enterHook!: () => void; const enteredHook = new Promise<void>((resolve) => { enterHook = resolve; });
    let releaseHook!: () => void; const heldHook = new Promise<void>((resolve) => { releaseHook = resolve; });
    let mutations = 0;
    const authority = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z',
      fault_hook: async (point) => {
        if (point === 'after_claim_before_invoke') {
          enterHook();
          await heldHook;
        }
      },
      mutate: async () => {
        mutations += 1;
        return { source_revision: 7, receipt_id: 'opaque-foreground' };
      },
    });
    const composition = createOrganizationTaskNodeComposition({ authority, recovery_poll_ms: 1_000, authenticate: async () => auth });
    const foreground = authority.reserve(auth, mutation);
    await enteredHook;

    const closing = composition.close();
    const concurrentEnvelope = { ...mutation.envelope, call_id: 'call-closing', idempotency_key: 'key-closing' };
    const concurrent: ManagedExternalDispatch = {
      ...mutation,
      call_id: concurrentEnvelope.call_id,
      idempotency_key: concurrentEnvelope.idempotency_key,
      envelope: concurrentEnvelope,
      request_sha256: managedRequestDigest('organization_assistant.task_mutate', mutation.args, concurrentEnvelope),
    };
    let closed = false;
    void closing.then(() => { closed = true; });
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(closed).toBe(false);
      await expect(authority.reserve(auth, concurrent)).rejects.toThrow('Organization Node task authority is closed');
      releaseHook();
      await expect(foreground).rejects.toThrow('Organization Node task authority is closed');
      await closing;
      expect(mutations).toBe(0);
    } finally {
      releaseHook();
      await Promise.allSettled([foreground, closing]);
      authority.close();
    }

    const reopened = new DurableOrganizationTaskAuthority({
      dir, evidence_key: evidenceKey, now: () => '2026-07-14T00:00:00.000Z',
      mutate: async () => {
        mutations += 1;
        return { source_revision: 7, receipt_id: 'opaque-recovered-foreground' };
      },
    });
    const recovery = createOrganizationTaskNodeComposition({ authority: reopened, recovery_poll_ms: 1_000, authenticate: async () => auth });
    try {
      await expect.poll(() => reopened.status(auth, { call_id: mutation.call_id, idempotency_key: mutation.idempotency_key, request_sha256: mutation.request_sha256 }), { timeout: 1_000 })
        .toMatchObject({ kind: 'receipt', receipt: { kind: 'succeeded', call_id: mutation.call_id } });
      expect(mutations).toBe(1);
    } finally {
      await recovery.close();
      reopened.close();
    }
  });
});
