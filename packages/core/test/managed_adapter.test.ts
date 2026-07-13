import { describe, expect, it, vi } from 'vitest';

import { AppRegistry, AppManifestError } from '../src/app/registry.js';
import type {
  AppManifest,
  ManagedAdapterDispatchOutcome,
  ManagedAdapterStatusOutcome,
  ManagedCommandCatalogEntry,
  ManagedExternalAdapter,
  ManagedExternalDispatch,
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
  dispatch: 'atomic_reserve_and_enqueue',
  request_digest: 'sha256',
  status_consistency: 'linearizable',
  terminal_receipts: 'immutable',
  retention: 'no_expiry',
} as const;

type RecordState = {
  call_id: string;
  idempotency_key: string;
  request_sha256: string;
  status: 'pending' | 'terminal';
  receipt?: CommandReceipt;
};

class AtomicInMemoryAdapter implements ManagedExternalAdapter {
  readonly protocol = PROTOCOL;
  readonly records = new Map<string, RecordState>();
  effects = 0;
  throwAfterCommit = false;
  gate: Promise<void> | null = null;

  async dispatch(request: ManagedExternalDispatch): Promise<ManagedAdapterDispatchOutcome> {
    const current = this.records.get(request.idempotency_key);
    if (current) {
      if (current.call_id !== request.call_id || current.request_sha256 !== request.request_sha256) {
        return {
          kind: 'conflict',
          call_id: request.call_id,
          idempotency_key: request.idempotency_key,
          request_sha256: request.request_sha256,
          existing_call_id: current.call_id,
          existing_idempotency_key: current.idempotency_key,
          existing_request_sha256: current.request_sha256,
        };
      }
      return current.status === 'terminal'
        ? { ...requestBinding(request), kind: 'receipt', receipt: current.receipt! }
        : { ...requestBinding(request), kind: 'pending' };
    }

    // Reservation binding and effect enqueue share this synchronous linearization point.
    const record: RecordState = { ...requestBinding(request), status: 'pending' };
    this.records.set(request.idempotency_key, record);
    this.effects += 1;
    if (this.throwAfterCommit) {
      this.throwAfterCommit = false;
      const receipt = terminalReceipt(request.call_id);
      record.status = 'terminal';
      record.receipt = receipt;
      throw new Error('response lost after commit');
    }
    await this.gate;
    const receipt = terminalReceipt(request.call_id);
    record.status = 'terminal';
    record.receipt = receipt;
    return { ...requestBinding(request), kind: 'receipt', receipt };
  }

  async status(request: ManagedExternalStatus): Promise<ManagedAdapterStatusOutcome> {
    const current = this.records.get(request.idempotency_key);
    if (!current) return { ...request, kind: 'not_found' };
    if (current.call_id !== request.call_id || current.request_sha256 !== request.request_sha256) {
      return {
        ...request,
        kind: 'conflict',
        existing_call_id: current.call_id,
        existing_idempotency_key: current.idempotency_key,
        existing_request_sha256: current.request_sha256,
      };
    }
    return current.status === 'terminal'
      ? { ...request, kind: 'receipt', receipt: current.receipt! }
      : { ...request, kind: 'pending' };
  }
}

function requestBinding(request: ManagedExternalDispatch) {
  return {
    call_id: request.call_id,
    idempotency_key: request.idempotency_key,
    request_sha256: request.request_sha256,
  };
}

function terminalReceipt(call_id: string): CommandReceipt {
  return Object.freeze({ kind: 'succeeded', call_id, result: { delivered: true } });
}

function manifest(legacy = vi.fn(async () => ({ ok: true }))): AppManifest {
  return {
    id: 'effects', version: '1.0.0', depends_on: [], tree_namespace: '/effects',
    initial_state: {}, state_schema: {}, builders: [],
    commands: [() => ({
      name: 'write_file', description: 'external file write', capabilities: [], invoke: legacy,
    })],
  };
}

function externalEntry(adapter: ManagedExternalAdapter): ManagedCommandCatalogEntry {
  return {
    full_name: 'effects.write_file',
    declaration: {
      effect: 'external', idempotency: 'keyed', reconciliation: 'status_lookup',
      sensitive_paths: ['/token'],
    },
    external: adapter,
  };
}

function registry(adapter: ManagedExternalAdapter): AppRegistry {
  const reg = new AppRegistry({ managed_catalog: [externalEntry(adapter)] });
  reg.install(manifest());
  return reg;
}

function operations(registry: AppRegistry): Operations {
  return new Operations(
    new BlockTree(),
    new PolicyEngine({ capability_resolver: (name) => registry.resolve_command(name)?.capabilities ?? [] }),
    registry,
  );
}

describe('atomic managed external adapter', () => {
  it('atomically enqueues exactly one effect under concurrent same-binding dispatch', async () => {
    const adapter = new AtomicInMemoryAdapter();
    let release!: () => void;
    adapter.gate = new Promise<void>((resolve) => { release = resolve; });
    const ops = operations(registry(adapter));

    const first = ops.invoke_managed('effects.write_file', { value: 1 }, ENVELOPE, { invoker: 'app' });
    await vi.waitFor(() => expect(adapter.effects).toBe(1));
    await expect(ops.invoke_managed(
      'effects.write_file', { value: 1 }, ENVELOPE, { invoker: 'app' },
    )).resolves.toEqual({
      kind: 'uncertain', reason: 'external dispatch is pending', safe_to_retry: false,
    });
    expect(adapter.effects).toBe(1);
    release();
    await expect(first).resolves.toMatchObject({ kind: 'receipt' });
  });

  it('recovers a lost committed response by safely redispatching with exactly one effect', async () => {
    const adapter = new AtomicInMemoryAdapter();
    adapter.throwAfterCommit = true;
    const ops = operations(registry(adapter));

    await expect(ops.invoke_managed(
      'effects.write_file', { value: 1 }, ENVELOPE, { invoker: 'app' },
    )).resolves.toEqual({
      kind: 'uncertain',
      reason: 'external adapter dispatch failed after crossing boundary: response lost after commit',
      safe_to_retry: false,
    });
    await expect(ops.invoke_managed(
      'effects.write_file', { value: 1 }, { ...ENVELOPE, attempt: 2 }, { invoker: 'app' },
    )).resolves.toMatchObject({ kind: 'receipt', receipt: { call_id: 'call-1' } });
    expect(adapter.effects).toBe(1);
  });

  it('maps same-key different-digest conflict to a deterministic rejected receipt', async () => {
    const adapter = new AtomicInMemoryAdapter();
    const ops = operations(registry(adapter));
    await ops.invoke_managed('effects.write_file', { value: 1 }, ENVELOPE, { invoker: 'app' });

    await expect(ops.invoke_managed(
      'effects.write_file', { value: 2 }, ENVELOPE, { invoker: 'app' },
    )).resolves.toEqual({
      kind: 'receipt',
      receipt: {
        kind: 'rejected', call_id: 'call-1',
        error: 'idempotency key is already bound to a different managed request',
      },
    });
    expect(adapter.effects).toBe(1);
  });

  it('maps a dispatch conflict with different call and current digest to uncertainty', async () => {
    const adapter = new AtomicInMemoryAdapter();
    adapter.dispatch = async (request) => ({
      ...requestBinding(request),
      kind: 'conflict',
      existing_call_id: 'other-call',
      existing_idempotency_key: request.idempotency_key,
      existing_request_sha256: request.request_sha256,
    });

    await expect(operations(registry(adapter)).invoke_managed(
      'effects.write_file', {}, ENVELOPE, { invoker: 'app' },
    )).resolves.toMatchObject({ kind: 'uncertain', safe_to_retry: false });
  });

  it('maps a status conflict with different call and current digest to unknown', async () => {
    const adapter = new AtomicInMemoryAdapter();
    adapter.status = async (request) => ({
      ...request,
      kind: 'conflict',
      existing_call_id: 'other-call',
      existing_idempotency_key: request.idempotency_key,
      existing_request_sha256: request.request_sha256,
    });

    await expect(operations(registry(adapter)).reconcile_managed(
      'effects.write_file', {}, ENVELOPE, { invoker: 'app' },
    )).resolves.toMatchObject({ kind: 'unknown', safe_to_retry: false });
  });

  it('uses status only for reconciliation and maps not_found to unknown', async () => {
    const adapter = new AtomicInMemoryAdapter();
    const dispatch = vi.spyOn(adapter, 'dispatch');
    const ops = operations(registry(adapter));

    await expect(ops.reconcile_managed(
      'effects.write_file', { value: 1 }, ENVELOPE, { invoker: 'app' },
    )).resolves.toEqual({
      kind: 'unknown', reason: 'adapter record not found after external dispatch', safe_to_retry: false,
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('requires exact echoed binding fields on every dispatch/status variant', async () => {
    const invalidDispatches = [
      { kind: 'pending', call_id: 'call-1', idempotency_key: 'key-1' },
      { kind: 'pending', call_id: 'call-1', idempotency_key: 'key-1', request_sha256: 'wrong' },
      { kind: 'pending', call_id: 'call-1', idempotency_key: 'key-1', request_sha256: 'x', extra: true },
    ];
    for (const invalid of invalidDispatches) {
      const adapter = new AtomicInMemoryAdapter();
      adapter.dispatch = async () => invalid as never;
      await expect(operations(registry(adapter)).invoke_managed(
        'effects.write_file', {}, ENVELOPE, { invoker: 'app' },
      )).resolves.toMatchObject({ kind: 'uncertain', safe_to_retry: false });
    }

    const adapter = new AtomicInMemoryAdapter();
    adapter.status = async () => ({ kind: 'not_found' } as never);
    await expect(operations(registry(adapter)).reconcile_managed(
      'effects.write_file', {}, ENVELOPE, { invoker: 'app' },
    )).resolves.toMatchObject({ kind: 'unknown', safe_to_retry: false });
  });

  it('maps malformed nested receipts and accessors to uncertainty after dispatch', async () => {
    const malformed = [
      { kind: 'receipt', call_id: 'call-1', idempotency_key: 'key-1', request_sha256: 'ignored', receipt: { kind: 'succeeded', call_id: 'other', result: null } },
      Object.defineProperty({}, 'kind', { enumerable: true, get: () => 'pending' }),
    ];
    for (const value of malformed) {
      const adapter = new AtomicInMemoryAdapter();
      adapter.dispatch = async () => value as never;
      await expect(operations(registry(adapter)).invoke_managed(
        'effects.write_file', {}, ENVELOPE, { invoker: 'app' },
      )).resolves.toMatchObject({ kind: 'uncertain', safe_to_retry: false });
    }
  });

  it('maps dispatch/status transport exceptions to non-retryable uncertainty/unknown', async () => {
    const adapter = new AtomicInMemoryAdapter();
    adapter.dispatch = async () => { throw new Error('dispatch unavailable'); };
    adapter.status = async () => { throw new Error('status unavailable'); };
    const ops = operations(registry(adapter));

    await expect(ops.invoke_managed(
      'effects.write_file', {}, ENVELOPE, { invoker: 'app' },
    )).resolves.toMatchObject({ kind: 'uncertain', safe_to_retry: false });
    await expect(ops.reconcile_managed(
      'effects.write_file', {}, ENVELOPE, { invoker: 'app' },
    )).resolves.toMatchObject({ kind: 'unknown', safe_to_retry: false });
  });

  const cycle: { self?: unknown } = {};
  cycle.self = cycle;
  const sparse = new Array(2);
  sparse[1] = 'present';
  class CustomValue { value = 1; }
  it.each([
    ['Date', new Date()], ['Map', new Map()], ['Set', new Set()],
    ['class', new CustomValue()], ['sparse', sparse], ['undefined', undefined],
    ['function', () => undefined], ['symbol', Symbol('x')], ['bigint', 1n],
    ['cycle', cycle], ['NaN', Number.NaN], ['Infinity', Infinity], ['negative zero', -0],
  ])('rejects non-canonical %s args before dispatch', async (_label, args) => {
    const adapter = new AtomicInMemoryAdapter();
    await expect(operations(registry(adapter)).invoke_managed(
      'effects.write_file', args, ENVELOPE, { invoker: 'app' },
    )).rejects.toThrow();
    expect(adapter.effects).toBe(0);
  });

  it('requires exact catalog declarations/protocol and snapshots bound methods', async () => {
    const adapter = new AtomicInMemoryAdapter();
    const entry = externalEntry(adapter);
    const reg = new AppRegistry({ managed_catalog: [entry] });
    reg.install(manifest());
    const replacement = vi.fn(async () => { throw new Error('replacement'); });
    (adapter as ManagedExternalAdapter).dispatch = replacement;
    (adapter.protocol as { retention: string }).retention = 'expires';

    await expect(operations(reg).invoke_managed(
      'effects.write_file', {}, ENVELOPE, { invoker: 'app' },
    )).resolves.toMatchObject({ kind: 'receipt' });
    expect(replacement).not.toHaveBeenCalled();

    const invalid = new AtomicInMemoryAdapter() as any;
    invalid.protocol = { ...PROTOCOL, retention: 'expires' };
    expect(() => new AppRegistry({ managed_catalog: [externalEntry(invalid as ManagedExternalAdapter)] })
      .install(manifest())).toThrow(AppManifestError);
  });

  it('captures each adapter method once before validation and never executes a later getter value', async () => {
    const validatedDispatch = vi.fn(async (request: ManagedExternalDispatch) => ({
      ...requestBinding(request), kind: 'receipt' as const, receipt: terminalReceipt(request.call_id),
    }));
    const unvalidatedDispatch = vi.fn(async () => { throw new Error('unvalidated dispatch'); });
    const validatedStatus = vi.fn(async (request: ManagedExternalStatus) => ({
      ...request, kind: 'not_found' as const,
    }));
    const unvalidatedStatus = vi.fn(async () => { throw new Error('unvalidated status'); });
    let dispatchReads = 0;
    let statusReads = 0;
    const adapter = {
      protocol: { ...PROTOCOL, retention: 'no_expiry' as const },
      get dispatch() {
        dispatchReads += 1;
        return dispatchReads === 1 ? validatedDispatch : unvalidatedDispatch;
      },
      get status() {
        statusReads += 1;
        return statusReads === 1 ? validatedStatus : unvalidatedStatus;
      },
    } as ManagedExternalAdapter;
    const ops = operations(registry(adapter));

    await expect(ops.invoke_managed(
      'effects.write_file', {}, ENVELOPE, { invoker: 'app' },
    )).resolves.toMatchObject({ kind: 'receipt' });
    await expect(ops.reconcile_managed(
      'effects.write_file', {}, ENVELOPE, { invoker: 'app' },
    )).resolves.toMatchObject({ kind: 'unknown', safe_to_retry: false });
    expect(dispatchReads).toBe(1);
    expect(statusReads).toBe(1);
    expect(validatedDispatch).toHaveBeenCalledOnce();
    expect(validatedStatus).toHaveBeenCalledOnce();
    expect(unvalidatedDispatch).not.toHaveBeenCalled();
    expect(unvalidatedStatus).not.toHaveBeenCalled();
  });

  it.each(['file', 'store', 'database', 'outbox', 'git', 'network', 'state'])
  ('fails closed for ordinary legacy %s writes without a catalog entry', async (kind) => {
    const legacy = vi.fn(async () => ({ ok: true }));
    const reg = new AppRegistry();
    reg.install({ ...manifest(legacy), commands: [() => ({
      name: `${kind}_write`, description: kind, capabilities: [], invoke: legacy,
    })] });
    await expect(operations(reg).invoke_managed(
      `effects.${kind}_write`, {}, ENVELOPE, { invoker: 'app' },
    )).rejects.toThrow('no managed command');
    expect(legacy).not.toHaveBeenCalled();
  });
});
