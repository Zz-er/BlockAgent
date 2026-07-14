import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { InvocationEnvelopeV1 } from '@block-agent/core/runtime/execution_contract.js';
import {
  DurableImDeliveryService,
  ImDeliveryBindingResolver,
  deliveryDigest,
  HttpImDeliveryServiceClient,
  type ImDeliveryServiceClient,
} from '../src/keyed_delivery.js';
import { ImProxyApp, type ImProxyState } from '../src/manifest.js';
import type { CommandManifest } from '@block-agent/core/app/types.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'im-delivery-')); dirs.push(dir); return dir; };

const ENVELOPE: InvocationEnvelopeV1 = {
  version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1',
  call_id: 'delivery-1', attempt: 1, idempotency_key: 'delivery-key-1',
  deadline_at: '2026-07-14T12:00:00.000Z', fence_token: 'fence-1',
};

describe('durable IM keyed delivery service', () => {
  it('atomically reserves sender/key/digest and dispatches a concurrent duplicate once', async () => {
    const service = new DurableImDeliveryService({ dir: temp() });
    let sends = 0;
    const request = { sender_scope: 'agent-a', idempotency_key: 'key-1', request_sha256: 'a'.repeat(64), binding_ref: 'binding-1' };
    const send = async () => { sends += 1; await Promise.resolve(); return { id: 'message-1', seq: 7 }; };

    const [left, right] = await Promise.all([
      service.reserve_and_send(request, send), service.reserve_and_send(request, send),
    ]);

    expect(sends).toBe(1);
    expect([left.kind, right.kind].sort()).toEqual(['pending', 'receipt']);
    await expect(service.reserve_and_send({ ...request, request_sha256: 'b'.repeat(64) }, send))
      .resolves.toMatchObject({ kind: 'conflict' });
    service.close();
  });

  it('keeps terminal lookup immutable across restart and never expires V1 records', async () => {
    const dir = temp();
    const request = { sender_scope: 'agent-a', idempotency_key: 'key-1', request_sha256: 'a'.repeat(64), binding_ref: 'binding-1' };
    const first = new DurableImDeliveryService({ dir });
    await first.reserve_and_send(request, async () => ({ id: 'message-1', seq: 9 }));
    first.close();
    const reopened = new DurableImDeliveryService({ dir });
    await expect(reopened.status({ sender_scope: request.sender_scope, idempotency_key: request.idempotency_key })).resolves.toMatchObject({
      kind: 'receipt', receipt: { message_id: 'message-1', seq: 9 },
    });
    await expect(reopened.status({ sender_scope: request.sender_scope, idempotency_key: 'missing' }))
      .resolves.toMatchObject({ kind: 'not_found' });
    reopened.close();
  });

  it('serializes reservation across two service instances sharing the real SQLite store', async () => {
    const dir = temp();
    const left = new DurableImDeliveryService({ dir });
    const right = new DurableImDeliveryService({ dir });
    const request = { sender_scope: 'agent-a', idempotency_key: 'key-x', request_sha256: 'c'.repeat(64), binding_ref: 'binding-1' };
    let sends = 0;
    const send = async () => { sends += 1; await Promise.resolve(); return { id: 'message-x', seq: 10 }; };
    const outcomes = await Promise.all([
      left.reserve_and_send(request, send), right.reserve_and_send(request, send),
    ]);
    expect(sends).toBe(1);
    expect(outcomes.map((item) => item.kind).sort()).toEqual(['pending', 'receipt']);
    left.close(); right.close();
  });
});

describe('composition-bound IM delivery handle', () => {
  it('binds the digest to binding ref plus exact UTF-8 bytes and exposes no target argument', async () => {
    const requests: unknown[] = [];
    const client: ImDeliveryServiceClient = {
      async deliver(request) { requests.push(request); return { kind: 'receipt', request_sha256: request.request_sha256, binding_ref: request.binding_ref, receipt: { message_id: 'm1', seq: 1 } }; },
      async status(request) { requests.push(request); return { kind: 'not_found' }; },
    };
    const resolver = new ImDeliveryBindingResolver({
      sender_scope: 'agent-a', client,
      bindings: { 'binding-1': { conversation_id: 'conv-secret' } },
      authorize_kernel_delivery() {},
    });
    const handle = await resolver.resolve('binding-1');
    expect(handle).not.toBeNull();

    const text = 'line 1\r\n中文  ';
    const envelope = { ...ENVELOPE, idempotency_key: deliveryDigest('binding-1', text) };
    await handle!.deliver(text, envelope);
    expect(requests[0]).toMatchObject({
      sender_scope: 'agent-a', binding_ref: 'binding-1', conversation_id: 'conv-secret',
      text: 'line 1\r\n中文  ', idempotency_key: envelope.idempotency_key,
    });
    expect(JSON.stringify(requests[0])).not.toContain('fence-1');
    expect(() => (handle!.deliver as Function)('x', ENVELOPE, 'redirected-conversation'))
      .toThrow(/exactly text and envelope/);
  });

  it('reconciles by key and digest without resending or accepting a redirected binding', async () => {
    let deliveries = 0;
    const client: ImDeliveryServiceClient = {
      async deliver(request) { deliveries += 1; return { kind: 'pending', request_sha256: request.request_sha256, binding_ref: request.binding_ref }; },
      async status() { return { kind: 'not_found' }; },
    };
    const resolver = new ImDeliveryBindingResolver({
      sender_scope: 'agent-a', client,
      bindings: { 'binding-1': { conversation_id: 'conv-1' }, 'binding-2': { conversation_id: 'conv-2' } },
      authorize_kernel_delivery() {},
    });
    const handle = await resolver.resolve('binding-1');
    const envelope = { ...ENVELOPE, idempotency_key: deliveryDigest('binding-1', 'hello') };
    await expect(handle!.deliver('hello', envelope)).resolves.toMatchObject({ kind: 'uncertain' });
    await expect(handle!.reconcile(envelope)).resolves.toMatchObject({ kind: 'unknown' });
    expect(deliveries).toBe(1);
  });
});

describe('IM delivery manifest policy', () => {
  it('keeps legacy reply unchanged and exposes one exact Kernel-only policy anchor', () => {
    const app = new ImProxyApp({ client: {} as never, dir: temp() });
    const state = { conversations: [], config: { window: 20, max_conversations: 50, coalesce_ms: 200 } } as ImProxyState;
    const commands = app.manifest().commands.map((factory) => factory(state)) as CommandManifest<ImProxyState>[];
    const legacy = commands.find((command) => command.name === 'reply')!;
    const kernel = commands.find((command) => command.name === 'reply_current_trigger')!;
    expect(legacy.allowed_invokers).toBeUndefined();
    expect(legacy.capabilities?.map((item) => item.name)).toEqual(['block:write', 'net:http']);
    expect(kernel.allowed_invokers).toEqual(['kernel']);
    expect(kernel.capabilities?.map((item) => item.name)).toEqual(['reply:current_trigger']);
  });
});

describe('IM delivery HTTP boundary', () => {
  it('derives sender scope from bearer auth and never sends it as caller-controlled data', async () => {
    const calls: { url: string; body?: unknown; authorization?: string }[] = [];
    const client = new HttpImDeliveryServiceClient({ base_url: 'http://im.local', token: 'secret-token',
      fetch: async (input, init) => {
        const authorization = (init?.headers as Record<string, string> | undefined)?.authorization;
        calls.push({
          url: String(input),
          ...(init?.body === undefined ? {} : { body: JSON.parse(String(init.body)) }),
          ...(authorization === undefined ? {} : { authorization }),
        });
        return new Response(JSON.stringify({ kind: 'pending', request_sha256: 'a'.repeat(64), binding_ref: 'binding-1' }),
          { status: 200, headers: { 'content-type': 'application/json' } });
      } });
    await client.deliver({ sender_scope: 'forged-sender', idempotency_key: 'key-1', request_sha256: 'a'.repeat(64),
      binding_ref: 'binding-1', conversation_id: 'conv-1', text: 'hello' });
    expect(calls[0]?.authorization).toBe('Bearer secret-token');
    expect(calls[0]?.body).not.toHaveProperty('sender_scope');
    expect(JSON.stringify(calls[0]?.body)).not.toContain('secret-token');
  });
});
