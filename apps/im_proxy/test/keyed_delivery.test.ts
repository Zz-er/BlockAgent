import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { CommandManifest } from '@block-agent/core/app/types.js';
import { AppRegistry } from '@block-agent/core/app/registry.js';
import { HttpImDeliveryServiceClient, IM_DELIVERY_POLICY_CATALOG_ENTRY, ImDeliveryBindingResolver, type ImDeliveryServiceClient } from '../src/keyed_delivery.js';
import { ImProxyApp, type ImProxyState } from '../src/manifest.js';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'im-delivery-')); dirs.push(dir); return dir; };
const envelope = { version: 1 as const, objective_id: 'o', run_id: 'r', turn_id: 't', call_id: 'd', attempt: 1,
  idempotency_key: 'key-1', deadline_at: '2026-07-14T12:00:00.000Z', fence_token: 'f' };

describe('strict keyed delivery client', () => {
  it('rejects a receipt with missing or additional fields', async () => {
    for (const response of [
      { kind: 'receipt', request_sha256: 'a'.repeat(64), binding_ref: 'b', idempotency_key: 'key-1' },
      { kind: 'receipt', request_sha256: 'a'.repeat(64), binding_ref: 'b', idempotency_key: 'key-1',
        receipt: { message_id: 'm', seq: 1, target: 'secret' } },
    ]) {
      const client = new HttpImDeliveryServiceClient({ base_url: 'http://im.local', token: 'token',
        fetch: async () => new Response(JSON.stringify(response), { status: 200 }) });
      await expect(client.status({ idempotency_key: 'key-1' })).resolves.toMatchObject({ kind: 'failed', code: 'remote_rejected' });
    }
  });

  it('treats wrong binding, digest, or key echoes as a definite failure for initial delivery and reconcile', async () => {
    const service: ImDeliveryServiceClient = {
      async deliver() { return { kind: 'receipt', binding_ref: 'redirected', request_sha256: 'a'.repeat(64),
        idempotency_key: 'other', receipt: { message_id: 'm', seq: 1 } }; },
      async status() { return { kind: 'receipt', binding_ref: 'redirected', request_sha256: 'a'.repeat(64),
        idempotency_key: 'other', receipt: { message_id: 'm', seq: 1 } }; },
    };
    const handle = await new ImDeliveryBindingResolver({ client: service,
      bindings: { binding: { conversation_id: 'conv' } } }).resolve('binding');
    await expect(handle!.deliver('hello', envelope)).resolves.toMatchObject({ kind: 'failed', code: 'binding_mismatch' });
    await expect(handle!.reconcile(envelope)).resolves.toMatchObject({ kind: 'conflict', code: 'binding_mismatch' });
  });

  it('classifies transport failure as uncertain without persisting the raw network error', async () => {
    const client = new HttpImDeliveryServiceClient({ base_url: 'https://secret.internal', token: 'secret-token',
      fetch: async () => { throw new Error('connect https://secret.internal?token=secret-token'); } });
    const handle = await new ImDeliveryBindingResolver({ client,
      bindings: { binding: { conversation_id: 'conv' } } }).resolve('binding');
    await expect(handle!.deliver('hello', envelope)).resolves.toEqual({ kind: 'uncertain', code: 'network' });
    await expect(handle!.reconcile(envelope)).resolves.toEqual({ kind: 'unknown', code: 'network' });
  });
});

describe('IM delivery manifest policy', () => {
  it('keeps legacy reply unchanged and exposes one exact Kernel-only policy anchor', () => {
    const app = new ImProxyApp({ client: {
      async listConversations() { return { conversations: [] }; },
      subscribe() { return () => undefined; }, close() {},
    } as never, dir: temp() });
    const state = { conversations: [], config: { window: 20, max_conversations: 50, coalesce_ms: 200 } } as ImProxyState;
    const commands = app.manifest().commands.map((factory) => factory(state)) as CommandManifest<ImProxyState>[];
    const legacy = commands.find((command) => command.name === 'reply')!;
    const kernel = commands.find((command) => command.name === 'reply_current_trigger')!;
    expect(legacy.allowed_invokers).toBeUndefined();
    expect(legacy.capabilities?.map((item) => item.name)).toEqual(['block:write', 'net:http']);
    expect(kernel.allowed_invokers).toEqual(['kernel']);
    expect(kernel.capabilities?.map((item) => item.name)).toEqual(['reply:current_trigger']);
    const registry = new AppRegistry({ managed_catalog: [IM_DELIVERY_POLICY_CATALOG_ENTRY] });
    registry.install(app.manifest());
    expect(registry.resolve_managed('im_proxy.reply_current_trigger')).toEqual({
      effect: 'read', idempotency: 'intrinsic', reconciliation: 'none',
    });
  });
});
