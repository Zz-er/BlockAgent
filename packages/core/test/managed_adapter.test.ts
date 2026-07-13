import { describe, expect, it, vi } from 'vitest';

import { AppRegistry, AppManifestError } from '../src/app/registry.js';
import type {
  AppManifest,
  ManagedExternalAdapter,
  ManagedExternalInvocation,
  ManagedExternalReservation,
  ManagedExternalStatus,
} from '../src/app/types.js';
import { BlockTree } from '../src/core/block.js';
import { Operations } from '../src/core/operations.js';
import { PolicyEngine } from '../src/core/policy.js';
import type { CommandReceipt, InvocationEnvelopeV1 } from '../src/runtime/execution_contract.js';

const ENVELOPE: InvocationEnvelopeV1 = {
  version: 1,
  objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', call_id: 'call-1',
  attempt: 1, idempotency_key: 'key-1', deadline_at: '2026-07-15T00:00:00.000Z',
  fence_token: 'fence-1',
};

const PROTOCOL = {
  version: 1,
  reservation: 'atomic',
  request_digest: 'sha256',
  status_consistency: 'linearizable',
  terminal_receipts: 'immutable',
  retention: 'no_expiry',
} as const;

type RecordState = {
  call_id: string;
  request_sha256: string;
  status: 'reserved' | 'pending' | 'terminal';
  receipt?: CommandReceipt;
};

class InMemoryManagedAdapter implements ManagedExternalAdapter {
  readonly protocol = PROTOCOL;
  readonly records = new Map<string, RecordState>();
  invokes = 0;
  invokeGate: Promise<void> | null = null;

  async reserve(request: ManagedExternalReservation) {
    const current = this.records.get(request.idempotency_key);
    if (current) {
      if (current.request_sha256 !== request.request_sha256 || current.call_id !== request.call_id) {
        return {
          kind: 'conflict' as const,
          call_id: current.call_id,
          idempotency_key: request.idempotency_key,
          request_sha256: current.request_sha256,
        };
      }
      return { kind: 'existing' as const, ...request };
    }
    // No await occurs before this set: reservation is one linearization point.
    this.records.set(request.idempotency_key, {
      call_id: request.call_id,
      request_sha256: request.request_sha256,
      status: 'reserved',
    });
    return { kind: 'reserved' as const, ...request };
  }

  async invoke(request: ManagedExternalInvocation) {
    this.invokes += 1;
    const record = this.records.get(request.envelope.idempotency_key)!;
    record.status = 'pending';
    await this.invokeGate;
    const receipt = Object.freeze({
      kind: 'succeeded' as const,
      call_id: request.envelope.call_id,
      result: { delivered: true },
    });
    record.status = 'terminal';
    record.receipt = receipt;
    return { kind: 'receipt' as const, receipt };
  }

  async status(request: ManagedExternalStatus) {
    const record = this.records.get(request.idempotency_key);
    if (!record) return { kind: 'not_found' as const };
    if (record.call_id !== request.call_id || record.request_sha256 !== request.request_sha256) {
      return { kind: 'conflict' as const };
    }
    if (record.status !== 'terminal') return { kind: 'pending' as const };
    return { kind: 'receipt' as const, receipt: record.receipt! };
  }
}

function externalManifest(adapter: ManagedExternalAdapter, legacy = vi.fn(async () => ({ ok: true }))): AppManifest {
  return {
    id: 'effects', version: '1.0.0', depends_on: [], tree_namespace: '/effects',
    initial_state: {}, state_schema: {}, builders: [],
    commands: [() => ({
      name: 'write_file', description: 'external file write', capabilities: [], invoke: legacy,
      managed: {
        declaration: {
          effect: 'external', idempotency: 'keyed', reconciliation: 'status_lookup',
          sensitive_paths: ['/token'],
        },
        external: adapter,
      },
    })],
  };
}

function operations(registry: AppRegistry): Operations {
  return new Operations(
    new BlockTree(),
    new PolicyEngine({ capability_resolver: (name) => registry.resolve_command(name)?.capabilities ?? [] }),
    registry,
  );
}

describe('managed external adapter', () => {
  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  const sparse = new Array(2);
  sparse[1] = 'present';
  class CustomValue { value = 1; }

  it.each([
    ['Date', new Date('2026-01-01T00:00:00.000Z')],
    ['Map', new Map([['x', 1]])],
    ['Set', new Set([1])],
    ['class instance', new CustomValue()],
    ['sparse array', sparse],
    ['undefined', undefined],
    ['function', () => undefined],
    ['symbol', Symbol('x')],
    ['bigint', 1n],
    ['cycle', cyclic],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('rejects non-canonical %s args before reservation', async (_label, args) => {
    const adapter = new InMemoryManagedAdapter();
    const registry = new AppRegistry();
    registry.install(externalManifest(adapter));

    await expect(operations(registry).invoke_managed(
      'effects.write_file', args, ENVELOPE, { invoker: 'app' },
    )).rejects.toThrow();
    expect(adapter.records.size).toBe(0);
    expect(adapter.invokes).toBe(0);
  });

  it('atomically reserves one canonical digest under concurrent invocation', async () => {
    const adapter = new InMemoryManagedAdapter();
    let release!: () => void;
    adapter.invokeGate = new Promise<void>((resolve) => { release = resolve; });
    const legacy = vi.fn(async () => ({ ok: true }));
    const registry = new AppRegistry();
    registry.install(externalManifest(adapter, legacy));
    const ops = operations(registry);

    const first = ops.invoke_managed('effects.write_file', { path: 'a', value: 'x' }, ENVELOPE, { invoker: 'app' });
    await vi.waitFor(() => expect(adapter.invokes).toBe(1));
    const second = await ops.invoke_managed('effects.write_file', { path: 'a', value: 'x' }, ENVELOPE, { invoker: 'app' });

    expect(second).toEqual({
      kind: 'uncertain',
      reason: 'adapter reports an existing non-terminal dispatch',
      safe_to_retry: false,
    });
    expect(adapter.invokes).toBe(1);
    expect(legacy).not.toHaveBeenCalled();
    release();
    await expect(first).resolves.toMatchObject({ kind: 'receipt', receipt: { call_id: 'call-1' } });
  });

  it('rejects the same key with a different canonical request digest', async () => {
    const adapter = new InMemoryManagedAdapter();
    const registry = new AppRegistry();
    registry.install(externalManifest(adapter));
    const ops = operations(registry);
    await ops.invoke_managed(
      'effects.write_file', { value: 1 }, ENVELOPE, { invoker: 'app' },
    );

    await expect(ops.invoke_managed(
      'effects.write_file', { value: 2 }, ENVELOPE, { invoker: 'app' },
    )).rejects.toThrow(/digest|conflict/);
    expect(adapter.invokes).toBe(1);
  });

  it('recovers dispatched calls only through status and maps not_found to unknown', async () => {
    const adapter = new InMemoryManagedAdapter();
    const registry = new AppRegistry();
    registry.install(externalManifest(adapter));
    const ops = operations(registry);

    await expect(ops.reconcile_managed(
      'effects.write_file', { value: 1 }, ENVELOPE, { invoker: 'app' },
    )).resolves.toEqual({
      kind: 'unknown',
      reason: 'adapter record not found after external dispatch',
      safe_to_retry: false,
    });
    expect(adapter.invokes).toBe(0);
  });

  it('maps an invoke transport rejection after reservation to immutable uncertainty', async () => {
    const adapter = new InMemoryManagedAdapter();
    adapter.invoke = async () => { throw new Error('connection reset after send'); };
    const registry = new AppRegistry();
    registry.install(externalManifest(adapter));

    const outcome = await operations(registry).invoke_managed(
      'effects.write_file', { value: 1 }, ENVELOPE, { invoker: 'app' },
    );

    expect(outcome).toEqual({
      kind: 'uncertain',
      reason: 'external adapter invoke failed after reservation: connection reset after send',
      safe_to_retry: false,
    });
    expect(Object.isFrozen(outcome)).toBe(true);
    expect(adapter.records.has('key-1')).toBe(true);
  });

  it('maps status transport failures after dispatch to fail-closed unknown/uncertain outcomes', async () => {
    const adapter = new InMemoryManagedAdapter();
    adapter.status = async () => { throw new Error('status unavailable'); };
    adapter.reserve = async (request) => ({ kind: 'existing', ...request });
    adapter.records.set('key-1', {
      call_id: 'call-1', request_sha256: 'not-used-by-throwing-status', status: 'pending',
    });
    const registry = new AppRegistry();
    registry.install(externalManifest(adapter));
    const ops = operations(registry);

    await expect(ops.reconcile_managed(
      'effects.write_file', { value: 1 }, ENVELOPE, { invoker: 'app' },
    )).resolves.toEqual({
      kind: 'unknown',
      reason: 'external adapter status failed after dispatch: status unavailable',
      safe_to_retry: false,
    });

    await expect(ops.invoke_managed(
      'effects.write_file', { value: 1 }, ENVELOPE, { invoker: 'app' },
    )).resolves.toEqual({
      kind: 'uncertain',
      reason: 'external adapter status failed after existing reservation: status unavailable',
      safe_to_retry: false,
    });
  });

  it('returns immutable terminal receipts and rejects call aliases or extra fields', async () => {
    const adapter = new InMemoryManagedAdapter();
    adapter.invoke = async (request) => ({
      kind: 'receipt',
      receipt: {
        kind: 'succeeded',
        call_id: 'another-call',
        result: { ok: true },
        state_delta: { compromised: true },
      },
    } as never);
    const registry = new AppRegistry();
    registry.install(externalManifest(adapter));

    await expect(operations(registry).invoke_managed(
      'effects.write_file', {}, ENVELOPE, { invoker: 'app' },
    )).rejects.toThrow(/call_id|unknown/);
  });

  it('rejects external registrations without the full declared protocol', () => {
    const invalid = new InMemoryManagedAdapter() as ManagedExternalAdapter & { protocol: unknown };
    (invalid as { protocol: unknown }).protocol = { ...PROTOCOL, retention: 'expires' };
    const registry = new AppRegistry();

    expect(() => registry.install(externalManifest(invalid as ManagedExternalAdapter))).toThrow(
      AppManifestError,
    );
  });

  it('locks protocol claims and adapter method bindings at registration', async () => {
    const adapter = new InMemoryManagedAdapter();
    const originalInvoke = adapter.invoke.bind(adapter);
    const replacement = vi.fn(async () => ({
      kind: 'uncertain' as const, reason: 'replacement ran', safe_to_retry: false as const,
    }));
    const registry = new AppRegistry();
    registry.install(externalManifest(adapter));

    (adapter.protocol as { retention: string }).retention = 'expires';
    (adapter as ManagedExternalAdapter).invoke = replacement;

    await expect(operations(registry).invoke_managed(
      'effects.write_file', { value: 1 }, ENVELOPE, { invoker: 'app' },
    )).resolves.toMatchObject({ kind: 'receipt' });
    expect(adapter.invokes).toBe(1);
    expect(replacement).not.toHaveBeenCalled();
    expect(originalInvoke).toBeTypeOf('function');
  });

  it.each(['file', 'store', 'database', 'outbox', 'git', 'network', 'state'])
  ('fails closed when an ordinary legacy write fixture is used as managed %s effect', async (kind) => {
    const legacy = vi.fn(async () => ({ ok: true, data: kind }));
    const registry = new AppRegistry();
    registry.install({
      ...externalManifest(new InMemoryManagedAdapter()),
      commands: [() => ({
        name: `${kind}_write`, description: `${kind} write`, capabilities: [], invoke: legacy,
      })],
    });

    await expect(operations(registry).invoke_managed(
      `effects.${kind}_write`, {}, ENVELOPE, { invoker: 'app' },
    )).rejects.toThrow(/managed/);
    expect(legacy).not.toHaveBeenCalled();
  });
});
