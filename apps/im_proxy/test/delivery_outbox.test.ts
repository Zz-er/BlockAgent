import { fork } from 'node:child_process';
import { createCipheriv, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import {
  DurableImDeliveryOutbox,
  HttpImDeliveryServiceClient,
  ImDeliveryBindingResolver,
  computeDeliveryDigest,
  createImDeliveryHttpHandler,
  type DeliveryRequest,
  type RemoteDeliveryTransport,
} from '../src/keyed_delivery.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'delivery-outbox-')); dirs.push(dir); return dir; };
const key = Buffer.alloc(32, 7);
const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as { DatabaseSync: typeof DatabaseSyncType };
const BINDING_A = 'imb_v1_abcdefghijklmnop';
const BINDING_B = 'imb_v1_qrstuvwxyzABCDEF';

class Remote implements RemoteDeliveryTransport {
  readonly protocol = { idempotency: 'atomic_keyed' as const, status: 'linearizable' as const };
  readonly receipts = new Map<string, { message_id: string; seq: number }>();
  sends = 0;
  readonly statusFields: string[][] = [];

  async status(request: { idempotency_key: string }, _options: { signal: AbortSignal }) {
    this.statusFields.push(Object.keys(request).sort());
    const receipt = this.receipts.get(request.idempotency_key);
    return receipt === undefined ? { kind: 'not_found' as const } : { kind: 'success' as const, receipt };
  }

  async send(request: DeliveryRequest & { request_sha256: string }, _options: { signal: AbortSignal }) {
    this.sends += 1;
    const receipt = { message_id: `message-${request.idempotency_key}`, seq: 11 };
    this.receipts.set(request.idempotency_key, receipt);
    return { kind: 'success' as const, receipt };
  }
}

describe('durable IM delivery outbox', () => {
  it('rejects a remote transport that cannot prove atomic keyed effects and linearizable lookup', () => {
    expect(() => new DurableImDeliveryOutbox({
      dir: temp(), encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      remote: {
        async status() { return { kind: 'not_found' }; },
        async send() { return { kind: 'success', receipt: { message_id: 'm', seq: 1 } }; },
      } as never,
    })).toThrow('atomic keyed send');
  });

  it('uses a fixed digest for exact UTF-8 bytes including replacement of a lone surrogate', () => {
    const exact = { binding_ref: BINDING_A, conversation_id: 'conv-\u5b57\u8282', text: '\ud83d\ude00e\u0301\ud800' };
    expect(computeDeliveryDigest(exact)).toBe(
      '557c87b24fb8f41c8e6a120c846831f73867eeaa2ed8b6c77685c1f710c57202',
    );
    expect(computeDeliveryDigest(exact)).not.toBe(computeDeliveryDigest({ ...exact, text: '\ud83d\ude00\u00e9\ud800' }));
    expect(computeDeliveryDigest(exact)).not.toBe(computeDeliveryDigest({ ...exact, conversation_id: 'conv-other' }));
  });

  it('upgrades the real c03 encrypted v2 schema into the sole canonical v3 database', async () => {
    const dir = temp();
    const pendingPayload = { binding_ref: BINDING_A, conversation_id: 'conv-v2', text: 'legacy plaintext' };
    writeC03V2(dir, [
      v2Row('v2-pending', pendingPayload, 'pending'),
      v2Row('v2-receipt', { binding_ref: BINDING_A, conversation_id: 'conv-r', text: 'sent' },
        'receipt', { message_id: 'legacy-message', seq: 17 }),
    ]);

    const outbox = new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      remote: new Remote() });
    await expect(outbox.status({ sender_scope: 'tenant-a:agent-a', idempotency_key: 'v2-pending' }))
      .resolves.toMatchObject({ kind: 'pending', request_sha256: computeDeliveryDigest(pendingPayload) });
    await expect(outbox.status({ sender_scope: 'tenant-a:agent-a', idempotency_key: 'v2-receipt' }))
      .resolves.toMatchObject({ kind: 'receipt', receipt: { message_id: 'legacy-message', seq: 17 } });
    outbox.close();

    expect(existsSync(join(dir, 'delivery-outbox-v2.db'))).toBe(false);
    const upgraded = new DatabaseSync(join(dir, 'delivery-outbox-v3.db'));
    expect(upgraded.prepare(`SELECT version FROM delivery_outbox_schema WHERE component='outbox'`).get())
      .toEqual({ version: 3 });
    expect(upgraded.prepare(`SELECT state FROM delivery_outbox_migrations WHERE source='delivery-outbox-v2.db'`).get())
      .toEqual({ state: 'complete' });
    const serialized = JSON.stringify(upgraded.prepare('SELECT * FROM delivery_outbox_v3').all());
    expect(serialized).not.toContain('legacy plaintext');
    expect(serialized).not.toContain('conv-v2');
    upgraded.close();
  });

  it('preserves an only-v3 889 fixture with pending, receipt, and failed semantics', async () => {
    const dir = temp();
    write889V3(dir, [
      v3Row('v3-pending', { binding_ref: BINDING_A, conversation_id: 'conv-p', text: 'pending' }, 'pending'),
      v3Row('v3-receipt', { binding_ref: BINDING_A, conversation_id: 'conv-r', text: 'receipt' },
        'receipt', { message_id: 'm-v3', seq: 31 }),
      v3Row('v3-failed', { binding_ref: BINDING_A, conversation_id: 'conv-f', text: 'failed' },
        'failed', undefined, 'remote_rejected'),
    ]);
    const outbox = new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      remote: new Remote() });
    await expect(outbox.status(scopeKey('v3-pending'))).resolves.toMatchObject({ kind: 'pending' });
    await expect(outbox.status(scopeKey('v3-receipt'))).resolves.toMatchObject({
      kind: 'receipt', receipt: { message_id: 'm-v3', seq: 31 },
    });
    await expect(outbox.status(scopeKey('v3-failed'))).resolves.toEqual({ kind: 'failed', code: 'remote_rejected' });
    outbox.close();
  });

  it('directly upgrades the real 97068 v3 table stored in the v2-named file', async () => {
    const dir = temp();
    write97068V3InV2File(dir, [
      v3Row('970-pending', { binding_ref: BINDING_A, conversation_id: 'conv-p', text: 'pending' }, 'pending'),
      v3Row('970-receipt', { binding_ref: BINDING_A, conversation_id: 'conv-r', text: 'receipt' },
        'receipt', { message_id: 'm-970', seq: 68 }),
      v3Row('970-failed', { binding_ref: BINDING_A, conversation_id: 'conv-f', text: 'failed' },
        'failed', undefined, 'remote_rejected'),
    ]);
    const outbox = new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      remote: new Remote() });
    await expect(outbox.status(scopeKey('970-pending'))).resolves.toMatchObject({ kind: 'pending' });
    await expect(outbox.status(scopeKey('970-receipt'))).resolves.toMatchObject({
      kind: 'receipt', receipt: { message_id: 'm-970', seq: 68 },
    });
    await expect(outbox.status(scopeKey('970-failed'))).resolves.toEqual({ kind: 'failed', code: 'remote_rejected' });
    outbox.close();
    expect(existsSync(join(dir, 'delivery-outbox-v2.db'))).toBe(false);
    const canonical = new DatabaseSync(join(dir, 'delivery-outbox-v3.db'));
    expect(canonical.prepare(`SELECT source_version,target_version,state FROM delivery_outbox_migrations
      WHERE source='delivery-outbox-v2.db'`).get()).toEqual({ source_version: 3, target_version: 3, state: 'complete' });
    canonical.close();
  });

  it('merges compatible v2 and v3 files without allowing pending to replace either terminal state', async () => {
    const dir = temp();
    const receiptPayload = { binding_ref: BINDING_A, conversation_id: 'conv-r', text: 'receipt' };
    const failedPayload = { binding_ref: BINDING_A, conversation_id: 'conv-f', text: 'failed' };
    writeC03V2(dir, [
      v2Row('shared-receipt', receiptPayload, 'receipt', { message_id: 'm-shared', seq: 41 }),
      v2Row('shared-failed', failedPayload, 'pending'),
      v2Row('v2-only', { binding_ref: BINDING_A, conversation_id: 'conv-only', text: 'only' }, 'pending'),
    ]);
    write889V3(dir, [
      v3Row('shared-receipt', receiptPayload, 'pending'),
      v3Row('shared-failed', failedPayload, 'failed', undefined, 'remote_rejected'),
    ]);
    const v2Backup = join(dir, 'v2-crash-residue.db');
    copyFileSync(join(dir, 'delivery-outbox-v2.db'), v2Backup);
    const outbox = new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      remote: new Remote() });
    await expect(outbox.status(scopeKey('shared-receipt'))).resolves.toMatchObject({
      kind: 'receipt', receipt: { message_id: 'm-shared', seq: 41 },
    });
    await expect(outbox.status(scopeKey('shared-failed'))).resolves.toEqual({ kind: 'failed', code: 'remote_rejected' });
    await expect(outbox.status(scopeKey('v2-only'))).resolves.toMatchObject({ kind: 'pending' });
    outbox.close();

    copyFileSync(v2Backup, join(dir, 'delivery-outbox-v2.db'));
    const restarted = new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'worker-b', lease_ms: 100,
      remote: new Remote() });
    await expect(restarted.status(scopeKey('shared-receipt'))).resolves.toMatchObject({ kind: 'receipt' });
    restarted.close();
    expect(existsSync(join(dir, 'delivery-outbox-v2.db'))).toBe(false);
  });

  it('fails closed and preserves both databases for binding, digest, and terminal conflicts', () => {
    const scenarios = [
      {
        name: 'binding',
        v2: v2Row('conflict', { binding_ref: BINDING_A, conversation_id: 'conv', text: 'same' }, 'pending'),
        v3: v3Row('conflict', { binding_ref: BINDING_B, conversation_id: 'conv', text: 'same' }, 'pending'),
      },
      {
        name: 'digest',
        v2: v2Row('conflict', { binding_ref: BINDING_A, conversation_id: 'conv', text: 'v2' }, 'pending'),
        v3: v3Row('conflict', { binding_ref: BINDING_A, conversation_id: 'conv', text: 'v3' }, 'pending'),
      },
      {
        name: 'terminal',
        v2: v2Row('conflict', { binding_ref: BINDING_A, conversation_id: 'conv', text: 'same' },
          'receipt', { message_id: 'm-v2', seq: 1 }),
        v3: v3Row('conflict', { binding_ref: BINDING_A, conversation_id: 'conv', text: 'same' },
          'receipt', { message_id: 'm-v3', seq: 2 }),
      },
    ];
    for (const scenario of scenarios) {
      const dir = temp(); writeC03V2(dir, [scenario.v2]); write889V3(dir, [scenario.v3]);
      expect(() => new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
        remote: new Remote() }), scenario.name).toThrow(/delivery outbox migration conflict/);
      expect(existsSync(join(dir, 'delivery-outbox-v2.db')), scenario.name).toBe(true);
      expect(existsSync(join(dir, 'delivery-outbox-v3.db')), scenario.name).toBe(true);
      const v2 = new DatabaseSync(join(dir, 'delivery-outbox-v2.db'));
      const v3 = new DatabaseSync(join(dir, 'delivery-outbox-v3.db'));
      expect(v2.prepare('SELECT count(*) AS count FROM delivery_outbox_v2').get()).toEqual({ count: 1 });
      expect(v3.prepare('SELECT count(*) AS count FROM delivery_outbox_v3').get()).toEqual({ count: 1 });
      v2.close(); v3.close();
    }
  });

  it('marks an unverifiable real encrypted v2 pending row as migration_required instead of sending it', async () => {
    const dir = temp(); const remote = new Remote();
    const row = v2Row('v2-corrupt', { binding_ref: BINDING_A, conversation_id: 'conv-v2', text: 'wrong digest' },
      'pending');
    writeC03V2(dir, [{ ...row, request_sha256: 'c'.repeat(64) }]);
    const outbox = new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'worker-a', lease_ms: 100, remote });
    await expect(outbox.status({ sender_scope: 'tenant-a:agent-a', idempotency_key: 'v2-corrupt' }))
      .resolves.toEqual({ kind: 'failed', code: 'migration_required' });
    await outbox.drain_once(); expect(remote.sends).toBe(0); outbox.close();
  });

  it('aborts hung remote operations and permits lease takeover', async () => {
    let now = 1_000; let aborted = false;
    const remote: RemoteDeliveryTransport = {
      protocol: { idempotency: 'atomic_keyed', status: 'linearizable' },
      status: async (_request, { signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => { aborted = true; resolve({ kind: 'retryable', code: 'timeout' }); });
      }),
      async send() { throw new Error('status timeout must not send'); },
    };
    const outbox = new DurableImDeliveryOutbox({
      dir: temp(), encryption_key: key, owner_id: 'worker-a', lease_ms: 20,
      remote_timeout_ms: 10, now: () => now, remote,
    });
    await outbox.reserve({ sender_scope: 'tenant-a:agent-a', binding_ref: BINDING_A, conversation_id: 'conv-a',
      idempotency_key: 'delivery-timeout', text: 'hello' });
    await expect(outbox.drain_once()).resolves.toBe(true);
    expect(aborted).toBe(true);
    now += 21;
    expect(outbox.claim_next()).toMatchObject({ idempotency_key: 'delivery-timeout', attempt: 2 });
    outbox.close();
  });

  it('aborts a hung remote send after status returns not_found', async () => {
    let aborted = false;
    const remote: RemoteDeliveryTransport = {
      protocol: { idempotency: 'atomic_keyed', status: 'linearizable' },
      async status() { return { kind: 'not_found' }; },
      send: async (_request, { signal }) => new Promise((resolve) => signal.addEventListener('abort', () => {
        aborted = true; resolve({ kind: 'retryable', code: 'timeout' });
      })),
    };
    const outbox = new DurableImDeliveryOutbox({ dir: temp(), encryption_key: key, owner_id: 'worker-a',
      lease_ms: 20, remote_timeout_ms: 10, remote });
    await outbox.reserve({ sender_scope: 'tenant-a:agent-a', binding_ref: BINDING_A, conversation_id: 'conv-a',
      idempotency_key: 'delivery-send-timeout', text: 'hello' });
    await expect(outbox.drain_once()).resolves.toBe(true); expect(aborted).toBe(true); outbox.close();
  });

  it('fails closed on a malformed remote status instead of treating it as not_found', async () => {
    let sends = 0;
    const remote: RemoteDeliveryTransport = {
      protocol: { idempotency: 'atomic_keyed', status: 'linearizable' },
      async status() { return { kind: 'unexpected' } as never; },
      async send() { sends += 1; return { kind: 'success', receipt: { message_id: 'm', seq: 1 } }; },
    };
    const outbox = new DurableImDeliveryOutbox({ dir: temp(), encryption_key: key, owner_id: 'worker-a',
      lease_ms: 20, remote_timeout_ms: 10, remote });
    await outbox.reserve({ sender_scope: 'tenant-a:agent-a', binding_ref: BINDING_A, conversation_id: 'conv-a',
      idempotency_key: 'delivery-malformed', text: 'hello' });
    await outbox.drain_once(); expect(sends).toBe(0);
    await expect(outbox.status({ sender_scope: 'tenant-a:agent-a', idempotency_key: 'delivery-malformed' }))
      .resolves.toEqual({ kind: 'failed', code: 'remote_rejected' });
    outbox.close();
  });

  it('binds ciphertext to row identity with AAD and never sends a swapped row', async () => {
    const dir = temp(); const remote = new Remote();
    const outbox = new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'worker-a', lease_ms: 100, remote });
    await outbox.reserve({ sender_scope: 'tenant-a:agent-a', binding_ref: BINDING_A, conversation_id: 'conv-a',
      idempotency_key: 'delivery-a', text: 'alpha' });
    await outbox.reserve({ sender_scope: 'tenant-a:agent-a', binding_ref: BINDING_B, conversation_id: 'conv-b',
      idempotency_key: 'delivery-b', text: 'beta' });
    const db = new DatabaseSync(join(dir, 'delivery-outbox-v3.db'));
    const other = db.prepare(`SELECT payload_nonce,payload_cipher,payload_tag FROM delivery_outbox_v3
      WHERE idempotency_key='delivery-b'`).get() as Record<string, unknown>;
    db.prepare(`UPDATE delivery_outbox_v3 SET payload_nonce=?,payload_cipher=?,payload_tag=?
      WHERE idempotency_key='delivery-a'`).run(other.payload_nonce as Buffer, other.payload_cipher as Buffer,
      other.payload_tag as Buffer);
    db.close();
    await expect(outbox.drain_once()).resolves.toBe(true);
    expect(remote.sends).toBe(0);
    await expect(outbox.status({ sender_scope: 'tenant-a:agent-a', idempotency_key: 'delivery-a' }))
      .resolves.toEqual({ kind: 'failed', code: 'payload_integrity_failed' });
    outbox.close();
  });

  it('persists deterministic remote rejection and does not retry it', async () => {
    let sends = 0;
    const remote: RemoteDeliveryTransport = {
      protocol: { idempotency: 'atomic_keyed', status: 'linearizable' },
      async status() { return { kind: 'not_found' }; },
      async send() { sends += 1; return { kind: 'rejected', code: 'remote_rejected' }; },
    };
    const outbox = new DurableImDeliveryOutbox({ dir: temp(), encryption_key: key, owner_id: 'worker-a', lease_ms: 20,
      remote_timeout_ms: 10, remote });
    await outbox.reserve({ sender_scope: 'tenant-a:agent-a', binding_ref: BINDING_A, conversation_id: 'conv-a',
      idempotency_key: 'delivery-rejected', text: 'hello' });
    await outbox.drain_once(); await outbox.drain_once();
    expect(sends).toBe(1);
    await expect(outbox.status({ sender_scope: 'tenant-a:agent-a', idempotency_key: 'delivery-rejected' }))
      .resolves.toEqual({ kind: 'failed', code: 'remote_rejected' });
    outbox.close();
  });

  it('takes over an expired owner lease and reconciles a remote commit without duplicating it', async () => {
    const dir = temp(); const remote = new Remote(); let now = 1_000;
    const first = new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      now: () => now, remote });
    const request = { sender_scope: 'tenant-a:agent-a', binding_ref: BINDING_A, conversation_id: 'conv-secret',
      idempotency_key: 'delivery-1', text: 'secret body' };
    await first.reserve(request);
    expect(first.claim_next()?.attempt).toBe(1);
    remote.receipts.set('delivery-1', { message_id: 'remote-committed', seq: 9 });
    first.close(); now += 101;
    const takeover = new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'worker-b', lease_ms: 100,
      now: () => now, remote });
    await takeover.drain_once();
    await expect(takeover.status({ sender_scope: request.sender_scope, idempotency_key: request.idempotency_key }))
      .resolves.toMatchObject({ kind: 'receipt', receipt: { message_id: 'remote-committed' } });
    expect(remote.sends).toBe(0);
    expect(remote.statusFields).toContainEqual(['idempotency_key', 'sender_scope']);
    expect(takeover.inspect(request)).toMatchObject({ owner_id: null, state: 'receipt', attempt: 2 });
    expect(JSON.stringify(takeover.inspect(request))).not.toContain('secret body');
    expect(JSON.stringify(takeover.inspect(request))).not.toContain('conv-secret');
    takeover.close();
  });

  it('keeps active pending work pending rather than reporting uncertain', async () => {
    const outbox = new DurableImDeliveryOutbox({ dir: temp(), encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      now: () => 1_000, remote: new Remote() });
    await outbox.reserve({ sender_scope: 'tenant-a:agent-a', binding_ref: BINDING_A, conversation_id: 'conv-a',
      idempotency_key: 'delivery-1', text: 'hello' });
    await expect(outbox.status({ sender_scope: 'tenant-a:agent-a', idempotency_key: 'delivery-1' }))
      .resolves.toMatchObject({ kind: 'pending' });
    outbox.close();
  });

  it('linearizes claims across two processes and permits takeover after the owner dies', async () => {
    const dir = temp(); const seed = new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'seed',
      lease_ms: 100, now: () => 1_000, remote: new Remote() });
    await seed.reserve({ sender_scope: 'tenant-a:agent-a', binding_ref: BINDING_A, conversation_id: 'conv-a',
      idempotency_key: 'delivery-race', text: 'hello' }); seed.close();
    const spawn = (owner: string, now: number) => fork(new URL('./delivery_outbox_child.ts', import.meta.url),
      [dir, owner, String(now)], { execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const result = (child: ReturnType<typeof spawn>) => new Promise<any>((resolve, reject) => {
      child.once('error', reject); child.once('message', resolve);
    });
    const left = spawn('left', 1_000); const right = spawn('right', 1_000);
    const [a, b] = await Promise.all([result(left), result(right)]);
    expect([a.claim, b.claim].filter(Boolean)).toHaveLength(1);
    const owner = a.claim === null ? right : left; const loser = owner === left ? right : left;
    await new Promise<void>((resolve) => loser.once('exit', resolve));
    owner.kill('SIGKILL'); await new Promise<void>((resolve) => owner.once('exit', resolve));
    const takeover = spawn('takeover', 1_101); const taken = await result(takeover);
    expect(taken.claim).toMatchObject({ idempotency_key: 'delivery-race', attempt: 2 });
    takeover.kill('SIGKILL'); await new Promise<void>((resolve) => takeover.once('exit', resolve));
  });
});

describe('authenticated IM delivery routes', () => {
  it('derives scope and exact text bytes from authentication and opaque binding authority', async () => {
    const remote = new Remote(); let remoteBytes = '';
    remote.send = async (request) => {
      remoteBytes = Buffer.from(request.text, 'utf8').toString('hex');
      const receipt = { message_id: 'message-byte-test', seq: 11 };
      remote.receipts.set(request.idempotency_key, receipt);
      return { kind: 'success', receipt };
    };
    const outbox = new DurableImDeliveryOutbox({ dir: temp(), encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      remote });
    const handler = createImDeliveryHttpHandler({ outbox,
      authenticate: async (token) => token === 'token-a' ? { sender_scope: 'tenant-a:agent-a', tenant_id: 'tenant-a' } : null,
      binding_resolver: { namespace: 'im_delivery_binding_v1',
        resolve: async (auth, ref) => auth.tenant_id === 'tenant-a' && ref === BINDING_A
          ? { conversation_id: 'conv-a' } : null },
    });
    const { server, base } = await listen(handler);
    const client = new HttpImDeliveryServiceClient({ base_url: base, token: 'token-a' });
    const resolver = new ImDeliveryBindingResolver({ client, bindings: { [BINDING_A]: { conversation_id: 'conv-a' } } });
    const handle = await resolver.resolve(BINDING_A);
    const text = '\ud83d\ude00e\u0301\ud800'; const digest = handle!.request_digest(text);
    const envelope = { version: 1 as const, objective_id: 'o', run_id: 'r', turn_id: 't', call_id: 'd', attempt: 1,
      idempotency_key: 'delivery-1', deadline_at: '2026-07-14T12:00:00.000Z', fence_token: 'f' };
    await expect(handle!.deliver(text, envelope)).resolves.toMatchObject({
      kind: 'pending', binding_ref: BINDING_A, request_sha256: digest, idempotency_key: 'delivery-1',
    });
    await waitFor(async () => (await handle!.reconcile(envelope)).kind === 'receipt');
    expect(remoteBytes).toBe('f09f988065cc81efbfbd');
    const denied = new ImDeliveryBindingResolver({ client, bindings: { [BINDING_B]: { conversation_id: 'conv-b' } } });
    await expect((await denied.resolve(BINDING_B))!.deliver('x', { ...envelope, idempotency_key: 'delivery-2' }))
      .resolves.toMatchObject({ kind: 'failed', code: 'permission_denied' });
    await close(server); outbox.close();
  });

  it('returns pending without waiting for a hung worker and rejects oversized bodies with 413', async () => {
    const remote: RemoteDeliveryTransport = {
      protocol: { idempotency: 'atomic_keyed', status: 'linearizable' },
      status: async (_request, { signal }) => new Promise((resolve) => signal.addEventListener('abort',
        () => resolve({ kind: 'retryable', code: 'timeout' }))),
      async send() { throw new Error('hung status must not send'); },
    };
    const outbox = new DurableImDeliveryOutbox({ dir: temp(), encryption_key: key, owner_id: 'worker-a', lease_ms: 500,
      remote_timeout_ms: 200, remote });
    const handler = createImDeliveryHttpHandler({ outbox, max_body_bytes: 160,
      authenticate: async () => ({ sender_scope: 'tenant-a:agent-a', tenant_id: 'tenant-a' }),
      binding_resolver: { namespace: 'im_delivery_binding_v1', resolve: async () => ({ conversation_id: 'conv-a' }) },
    });
    const { server, base } = await listen(handler); const started = Date.now();
    const headers = { authorization: 'Bearer token', 'content-type': 'application/json' };
    const pending = await fetch(`${base}/im/delivery/v1/reserve`, { method: 'POST', headers, body: JSON.stringify({
      binding_ref: BINDING_A, idempotency_key: 'delivery-pending', text: 'hello',
    }) });
    expect(await pending.json()).toMatchObject({ kind: 'pending' });
    expect(Date.now() - started).toBeLessThan(100);
    const oversized = await fetch(`${base}/im/delivery/v1/reserve`, { method: 'POST', headers, body: JSON.stringify({
      binding_ref: BINDING_A, idempotency_key: 'delivery-large', text: 'x'.repeat(300),
    }) });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ kind: 'failed', code: 'body_too_large' });
    await close(server); outbox.close();
  });

  it('rejects a malformed opaque binding before invoking tenant authority', async () => {
    let resolutions = 0;
    const outbox = new DurableImDeliveryOutbox({ dir: temp(), encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      remote: new Remote() });
    const handler = createImDeliveryHttpHandler({ outbox,
      authenticate: async () => ({ sender_scope: 'tenant-a:agent-a', tenant_id: 'tenant-a' }),
      binding_resolver: { namespace: 'im_delivery_binding_v1', resolve: async () => { resolutions += 1; return { conversation_id: 'conv-a' }; } },
    });
    const { server, base } = await listen(handler);
    const response = await fetch(`${base}/im/delivery/v1/reserve`, { method: 'POST', headers: {
      authorization: 'Bearer token', 'content-type': 'application/json' }, body: JSON.stringify({
      binding_ref: 'tenant-a/conv-a', idempotency_key: 'delivery-invalid', text: 'hello',
    }) });
    expect(response.status).toBe(400); expect(resolutions).toBe(0);
    await close(server); outbox.close();
  });

  it('aborts a hung authentication dependency and returns structured 504', async () => {
    let aborted = false;
    const outbox = new DurableImDeliveryOutbox({ dir: temp(), encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      remote: new Remote() });
    const handler = createImDeliveryHttpHandler({ outbox, dependency_timeout_ms: 10,
      authenticate: async (_token, { signal }) => new Promise((resolve) => signal.addEventListener('abort', () => {
        aborted = true; resolve(null);
      })),
      binding_resolver: { namespace: 'im_delivery_binding_v1', resolve: async () => ({ conversation_id: 'conv-a' }) },
    });
    const { server, base } = await listen(handler);
    const response = await fetch(`${base}/im/delivery/v1/status?idempotency_key=key`, {
      headers: { authorization: 'Bearer token' },
    });
    expect(response.status).toBe(504); expect(aborted).toBe(true);
    expect(await response.json()).toEqual({ kind: 'failed', code: 'dependency_timeout' });
    await close(server); outbox.close();
  });

  it('aborts a hung binding resolver and returns structured 504', async () => {
    let aborted = false;
    const outbox = new DurableImDeliveryOutbox({ dir: temp(), encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      remote: new Remote() });
    const handler = createImDeliveryHttpHandler({ outbox, dependency_timeout_ms: 10,
      authenticate: async () => ({ sender_scope: 'tenant-a:agent-a', tenant_id: 'tenant-a' }),
      binding_resolver: { namespace: 'im_delivery_binding_v1',
        resolve: async (_auth, _binding, { signal }) => new Promise((resolve) => signal.addEventListener('abort', () => {
          aborted = true; resolve(null);
        })) },
    });
    const { server, base } = await listen(handler);
    const response = await fetch(`${base}/im/delivery/v1/reserve`, { method: 'POST', headers: {
      authorization: 'Bearer token', 'content-type': 'application/json' }, body: JSON.stringify({
      binding_ref: BINDING_A, idempotency_key: 'binding-timeout', text: 'hello',
    }) });
    expect(response.status).toBe(504); expect(aborted).toBe(true);
    expect(await response.json()).toEqual({ kind: 'failed', code: 'dependency_timeout' });
    await close(server); outbox.close();
  });

  it('redacts a rejected dependency and returns structured 503', async () => {
    const outbox = new DurableImDeliveryOutbox({ dir: temp(), encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      remote: new Remote() });
    const handler = createImDeliveryHttpHandler({ outbox, dependency_timeout_ms: 10,
      authenticate: async () => { throw new Error('https://secret.internal?token=secret'); },
      binding_resolver: { namespace: 'im_delivery_binding_v1', resolve: async () => ({ conversation_id: 'conv-a' }) },
    });
    const { server, base } = await listen(handler);
    const response = await fetch(`${base}/im/delivery/v1/status?idempotency_key=key`, {
      headers: { authorization: 'Bearer token' },
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ kind: 'failed', code: 'dependency_unavailable' });
    await close(server); outbox.close();
  });
});

interface FixtureRow {
  readonly sender_scope: string;
  readonly idempotency_key: string;
  readonly request_sha256: string;
  readonly binding_ref: string;
  readonly payload: { readonly binding_ref: string; readonly conversation_id: string; readonly text: string };
  readonly state: 'pending' | 'receipt' | 'failed';
  readonly receipt?: { readonly message_id: string; readonly seq: number };
  readonly error_code?: string;
}

function scopeKey(idempotency_key: string) {
  return { sender_scope: 'tenant-a:agent-a', idempotency_key };
}

function v2Row(idempotency_key: string, payload: FixtureRow['payload'], state: 'pending' | 'receipt',
  receipt?: FixtureRow['receipt']): FixtureRow {
  return { ...scopeKey(idempotency_key), request_sha256: computeDeliveryDigest(payload),
    binding_ref: payload.binding_ref, payload, state, ...(receipt === undefined ? {} : { receipt }) };
}

function v3Row(idempotency_key: string, payload: FixtureRow['payload'], state: FixtureRow['state'],
  receipt?: FixtureRow['receipt'], error_code?: string): FixtureRow {
  return { ...scopeKey(idempotency_key), request_sha256: computeDeliveryDigest(payload),
    binding_ref: payload.binding_ref, payload, state, ...(receipt === undefined ? {} : { receipt }),
    ...(error_code === undefined ? {} : { error_code }) };
}

function writeC03V2(dir: string, rows: readonly FixtureRow[]): void {
  const db = new DatabaseSync(join(dir, 'delivery-outbox-v2.db'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE delivery_outbox_v2 (
      sender_scope TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_sha256 TEXT NOT NULL,
      binding_ref TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','receipt','conflict')),
      payload_nonce BLOB NOT NULL, payload_cipher BLOB NOT NULL, payload_tag BLOB NOT NULL,
      owner_id TEXT, lease_until INTEGER, attempt INTEGER NOT NULL DEFAULT 0,
      message_id TEXT, seq INTEGER, error_code TEXT,
      PRIMARY KEY(sender_scope,idempotency_key)
    ) STRICT`);
  const insert = db.prepare(`INSERT INTO delivery_outbox_v2
    (sender_scope,idempotency_key,request_sha256,binding_ref,state,payload_nonce,payload_cipher,payload_tag,
     message_id,seq,error_code) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  for (const row of rows) {
    const encrypted = fixtureCipher(row, false);
    insert.run(row.sender_scope, row.idempotency_key, row.request_sha256, row.binding_ref, row.state,
      encrypted.nonce, encrypted.cipher, encrypted.tag, row.receipt?.message_id ?? null,
      row.receipt?.seq ?? null, row.error_code ?? null);
  }
  db.close();
}

function write889V3(dir: string, rows: readonly FixtureRow[]): void {
  writeV3File(join(dir, 'delivery-outbox-v3.db'), rows);
}

function write97068V3InV2File(dir: string, rows: readonly FixtureRow[]): void {
  const path = join(dir, 'delivery-outbox-v2.db'); writeV3File(path, rows);
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE delivery_outbox_schema (
    component TEXT PRIMARY KEY, version INTEGER NOT NULL
  ) STRICT`);
  db.prepare(`INSERT INTO delivery_outbox_schema(component,version) VALUES('outbox',3)`).run();
  db.close();
}

function writeV3File(path: string, rows: readonly FixtureRow[]): void {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE delivery_outbox_v3 (
      sender_scope TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_sha256 TEXT NOT NULL,
      binding_ref TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','receipt','failed')),
      payload_nonce BLOB NOT NULL, payload_cipher BLOB NOT NULL, payload_tag BLOB NOT NULL,
      owner_id TEXT, lease_until INTEGER, attempt INTEGER NOT NULL DEFAULT 0,
      message_id TEXT, seq INTEGER, error_code TEXT,
      PRIMARY KEY(sender_scope,idempotency_key)
    ) STRICT`);
  const insert = db.prepare(`INSERT INTO delivery_outbox_v3
    (sender_scope,idempotency_key,request_sha256,binding_ref,state,payload_nonce,payload_cipher,payload_tag,
     message_id,seq,error_code) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  for (const row of rows) {
    const encrypted = fixtureCipher(row, true);
    insert.run(row.sender_scope, row.idempotency_key, row.request_sha256, row.binding_ref, row.state,
      encrypted.nonce, encrypted.cipher, encrypted.tag, row.receipt?.message_id ?? null,
      row.receipt?.seq ?? null, row.error_code ?? null);
  }
  db.close();
}

function fixtureCipher(row: FixtureRow, aad: boolean) {
  const nonce = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, nonce);
  if (aad) cipher.setAAD(fixtureAad(row));
  const bytes = Buffer.from(JSON.stringify(row.payload), 'utf8');
  return { nonce, cipher: Buffer.concat([cipher.update(bytes), cipher.final()]), tag: cipher.getAuthTag() };
}

function fixtureAad(row: FixtureRow): Buffer {
  const chunks = [Buffer.from('blockagent-im-outbox-aad-v3\0', 'utf8')];
  for (const value of [row.sender_scope, row.idempotency_key, row.request_sha256, row.binding_ref]) {
    const bytes = Buffer.from(value, 'utf8'); chunks.push(Buffer.from(`${bytes.length}:`, 'ascii'), bytes);
  }
  return Buffer.concat(chunks);
}

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>) {
  const server = createServer(handler); await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); if (address === null || typeof address === 'string') throw new Error('no address');
  return { server, base: `http://127.0.0.1:${address.port}` };
}

async function close(server: ReturnType<typeof createServer>): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function waitFor(predicate: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition did not become true');
}
