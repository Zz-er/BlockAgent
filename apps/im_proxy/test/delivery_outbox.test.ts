import { createServer } from 'node:http';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DurableImDeliveryOutbox,
  HttpImDeliveryServiceClient,
  ImDeliveryBindingResolver,
  computeDeliveryDigest,
  createImDeliveryHttpHandler,
  type RemoteDeliveryTransport,
} from '../src/keyed_delivery.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'delivery-outbox-')); dirs.push(dir); return dir; };
const key = Buffer.alloc(32, 7);

class Remote implements RemoteDeliveryTransport {
  readonly protocol = { idempotency: 'atomic_keyed' as const, status: 'linearizable' as const };
  readonly receipts = new Map<string, { message_id: string; seq: number }>();
  sends = 0;
  async status(request: { idempotency_key: string }) {
    const receipt = this.receipts.get(request.idempotency_key);
    return receipt === undefined ? { kind: 'not_found' as const } : { kind: 'receipt' as const, receipt };
  }
  async send(request: { idempotency_key: string }) {
    this.sends += 1;
    const receipt = { message_id: `message-${request.idempotency_key}`, seq: 11 };
    this.receipts.set(request.idempotency_key, receipt);
    return receipt;
  }
}

describe('durable IM delivery outbox', () => {
  it('rejects a remote transport that cannot prove atomic keyed effects and linearizable lookup', () => {
    expect(() => new DurableImDeliveryOutbox({ dir: temp(), encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      remote: { async status() { return { kind: 'not_found' }; }, async send() { return { message_id: 'm', seq: 1 }; } } as never }))
      .toThrow('atomic keyed send');
  });
  it('computes the authoritative digest from binding, conversation identity, and exact UTF-8 text', () => {
    expect(computeDeliveryDigest({ binding_ref: 'opaque-1', conversation_id: 'conv-1', text: 'a\r\n中文  ' }))
      .not.toBe(computeDeliveryDigest({ binding_ref: 'opaque-1', conversation_id: 'conv-2', text: 'a\r\n中文  ' }));
    expect(computeDeliveryDigest({ binding_ref: 'opaque-1', conversation_id: 'conv-1', text: 'a\r\n中文  ' }))
      .not.toBe(computeDeliveryDigest({ binding_ref: 'opaque-1', conversation_id: 'conv-1', text: 'a\n中文  ' }));
  });

  it('takes over an expired owner lease and reconciles a remote commit without duplicating it', async () => {
    const dir = temp(); const remote = new Remote(); let now = 1_000;
    const first = new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      now: () => now, remote });
    const request = { sender_scope: 'tenant-a:agent-a', binding_ref: 'opaque-a', conversation_id: 'conv-secret',
      idempotency_key: 'delivery-1', text: 'secret body' };
    await first.reserve(request);
    const claimed = first.claim_next();
    expect(claimed?.attempt).toBe(1);
    remote.receipts.set('delivery-1', { message_id: 'remote-committed', seq: 9 });
    first.close();

    now += 101;
    const takeover = new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'worker-b', lease_ms: 100,
      now: () => now, remote });
    await takeover.drain_once();
    await expect(takeover.status({ sender_scope: request.sender_scope, idempotency_key: request.idempotency_key }))
      .resolves.toMatchObject({ kind: 'receipt', receipt: { message_id: 'remote-committed' } });
    expect(remote.sends).toBe(0);
    expect(takeover.inspect(request)).toMatchObject({ owner_id: 'worker-b', attempt: 2 });
    expect(JSON.stringify(takeover.inspect(request))).not.toContain('secret body');
    expect(JSON.stringify(takeover.inspect(request))).not.toContain('conv-secret');
    takeover.close();
  });

  it('keeps active pending work pending rather than reporting uncertain', async () => {
    const remote = new Remote();
    const outbox = new DurableImDeliveryOutbox({ dir: temp(), encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      now: () => 1_000, remote });
    await outbox.reserve({ sender_scope: 'tenant-a:agent-a', binding_ref: 'opaque-a', conversation_id: 'conv-a',
      idempotency_key: 'delivery-1', text: 'hello' });
    await expect(outbox.status({ sender_scope: 'tenant-a:agent-a', idempotency_key: 'delivery-1' }))
      .resolves.toMatchObject({ kind: 'pending' });
    outbox.close();
  });

  it('linearizes claims across two processes and permits takeover after the owner dies', async () => {
    const dir = temp(); const remote = new Remote();
    const seed = new DurableImDeliveryOutbox({ dir, encryption_key: key, owner_id: 'seed', lease_ms: 100,
      now: () => 1_000, remote });
    await seed.reserve({ sender_scope: 'tenant-a:agent-a', binding_ref: 'opaque-a', conversation_id: 'conv-a',
      idempotency_key: 'delivery-race', text: 'hello' }); seed.close();
    const spawn = (owner: string, now: number) => fork(new URL('./delivery_outbox_child.ts', import.meta.url),
      [dir, owner, String(now)], { execArgv: ['--import', 'tsx'], stdio: ['ignore','ignore','inherit','ipc'] });
    const left = spawn('left', 1_000); const right = spawn('right', 1_000);
    const result = (child: ReturnType<typeof spawn>) => new Promise<any>((resolve, reject) => {
      child.once('error', reject); child.once('message', (message) => resolve(message));
    });
    const [a, b] = await Promise.all([result(left), result(right)]);
    expect([a.claim, b.claim].filter(Boolean)).toHaveLength(1);
    const owner = a.claim === null ? right : left; const loser = owner === left ? right : left;
    await new Promise<void>((resolve) => loser.once('exit', () => resolve()));
    owner.kill('SIGKILL'); await new Promise<void>((resolve) => owner.once('exit', () => resolve()));
    const takeover = spawn('takeover', 1_101); const taken = await result(takeover);
    expect(taken.claim).toMatchObject({ idempotency_key: 'delivery-race', attempt: 2 });
    takeover.kill('SIGKILL'); await new Promise<void>((resolve) => takeover.once('exit', () => resolve()));
  });
});

describe('authenticated IM delivery routes', () => {
  it('derives sender scope and conversation from server authentication and tenant-scoped binding permissions', async () => {
    const remote = new Remote();
    const outbox = new DurableImDeliveryOutbox({ dir: temp(), encryption_key: key, owner_id: 'worker-a', lease_ms: 100,
      now: () => 1_000, remote });
    const handler = createImDeliveryHttpHandler({ outbox,
      authenticate: async (token) => token === 'token-a' ? { sender_scope: 'tenant-a:agent-a', tenant_id: 'tenant-a' } : null,
      resolve_binding: async (auth, ref) => auth.tenant_id === 'tenant-a' && ref === 'opaque-a'
        ? { conversation_id: 'conv-a' } : null });
    const server = createServer(handler); await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address(); if (address === null || typeof address === 'string') throw new Error('no address');
    const client = new HttpImDeliveryServiceClient({ base_url: `http://127.0.0.1:${address.port}`, token: 'token-a' });
    const resolver = new ImDeliveryBindingResolver({ client, bindings: { 'opaque-a': { conversation_id: 'conv-a' } } });
    const handle = await resolver.resolve('opaque-a');
    const text = 'hello\r\n世界'; const digest = handle!.request_digest(text);
    const envelope = { version: 1 as const, objective_id: 'o', run_id: 'r', turn_id: 't', call_id: 'd', attempt: 1,
      idempotency_key: 'delivery-1', deadline_at: '2026-07-14T12:00:00.000Z', fence_token: 'f' };
    const outcome = await handle!.deliver(text, envelope);
    expect(outcome).toMatchObject({ kind: 'receipt', binding_ref: 'opaque-a', request_sha256: digest,
      idempotency_key: 'delivery-1' });

    const denied = new ImDeliveryBindingResolver({ client, bindings: { 'opaque-b': { conversation_id: 'conv-b' } } });
    await expect((await denied.resolve('opaque-b'))!.deliver('x', { ...envelope, idempotency_key: 'delivery-2' }))
      .resolves.toMatchObject({ kind: 'failed', code: 'permission_denied' });
    await new Promise<void>((resolve) => server.close(() => resolve())); outbox.close();
  });
});
