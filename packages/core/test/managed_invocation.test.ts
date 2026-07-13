import { describe, expect, it, vi } from 'vitest';

import { AppRegistry, AppManifestError } from '../src/app/registry.js';
import type {
  AppManifest,
  ManagedCommandDeclaration,
} from '../src/app/types.js';
import { BlockTree } from '../src/core/block.js';
import { Operations } from '../src/core/operations.js';
import { PolicyEngine } from '../src/core/policy.js';
import type { InvocationEnvelopeV1 } from '../src/runtime/execution_contract.js';

const ENVELOPE: InvocationEnvelopeV1 = {
  version: 1,
  objective_id: 'objective-1',
  run_id: 'run-1',
  turn_id: 'turn-1',
  call_id: 'call-1',
  attempt: 1,
  idempotency_key: 'key-1',
  deadline_at: '2026-07-15T00:00:00.000Z',
  fence_token: 'fence-1',
};

const READ_DECLARATION: ManagedCommandDeclaration = {
  effect: 'read',
  idempotency: 'intrinsic',
  reconciliation: 'none',
};

function manifest(command: AppManifest['commands'][number]): AppManifest {
  return {
    id: 'managed',
    version: '1.0.0',
    depends_on: [],
    tree_namespace: '/managed',
    initial_state: { secret: 'state-must-not-leak' },
    state_schema: {},
    builders: [],
    commands: [command],
  };
}

function operations(registry: AppRegistry): Operations {
  const policy = new PolicyEngine({
    capability_resolver: (name) => registry.resolve_command(name)?.capabilities ?? [],
  });
  return new Operations(new BlockTree(), policy, registry);
}

describe('managed readonly invocation', () => {
  it('uses a separate immutable entry while preserving legacy invoke', async () => {
    const legacy = vi.fn(async () => ({ ok: true, data: 'legacy' }));
    let seenArgs: unknown;
    let seenEnvelope: unknown;
    const managed = vi.fn(async (args: unknown, envelope: InvocationEnvelopeV1) => {
      seenArgs = args;
      seenEnvelope = envelope;
      expect(Object.isFrozen(args)).toBe(true);
      expect(Object.isFrozen(envelope)).toBe(true);
      return { kind: 'succeeded' as const, call_id: envelope.call_id, result: { value: 1 } };
    });
    const registry = new AppRegistry();
    registry.install(manifest(() => ({
      name: 'inspect',
      description: 'managed readonly query',
      readonly: true,
      capabilities: [],
      invoke: legacy,
      managed: { declaration: READ_DECLARATION, readonly: managed },
    })));

    const args = { nested: { value: 1 } };
    const envelope = { ...ENVELOPE };
    const outcome = await operations(registry).invoke_managed(
      'managed.inspect',
      args,
      envelope,
      { invoker: 'app', trust: 'trusted' },
    );

    expect(outcome).toEqual({
      kind: 'receipt',
      receipt: { kind: 'succeeded', call_id: 'call-1', result: { value: 1 } },
    });
    expect(outcome.kind).toBe('receipt');
    if (outcome.kind !== 'receipt') throw new Error('expected receipt');
    expect(Object.isFrozen(outcome)).toBe(true);
    expect(Object.isFrozen(outcome.receipt)).toBe(true);
    expect(Object.isFrozen(outcome.receipt.kind === 'succeeded' && outcome.receipt.result)).toBe(true);
    expect(() => {
      ((outcome.receipt as { result: { value: number } }).result.value) = 9;
    }).toThrow();
    expect(legacy).not.toHaveBeenCalled();
    expect(managed).toHaveBeenCalledOnce();
    expect(managed.mock.calls[0]).toHaveLength(2);
    expect(seenArgs).not.toBe(args);
    expect(seenEnvelope).not.toBe(envelope);

    await expect(registry.route(
      'managed.inspect',
      {},
      { invoker: 'app', trust: 'trusted' },
    )).resolves.toEqual({ ok: true, data: 'legacy' });
    expect(legacy).toHaveBeenCalledOnce();
  });

  it('re-executes readonly recovery with the same binding and increasing attempt', async () => {
    const attempts: number[] = [];
    const registry = new AppRegistry();
    registry.install(manifest(() => ({
      name: 'inspect',
      description: 'managed readonly query',
      readonly: true,
      capabilities: [],
      invoke: async () => ({ ok: false, error: 'legacy must not run' }),
      managed: {
        declaration: READ_DECLARATION,
        readonly: async (_args, envelope) => {
          attempts.push(envelope.attempt);
          return { kind: 'succeeded', call_id: envelope.call_id, result: envelope.attempt };
        },
      },
    })));
    const ops = operations(registry);

    await ops.invoke_managed(
      'managed.inspect', {}, ENVELOPE, { invoker: 'app' },
    );
    await ops.invoke_managed(
      'managed.inspect',
      {},
      { ...ENVELOPE, attempt: 2 },
      { invoker: 'app' },
    );

    expect(attempts).toEqual([1, 2]);
  });

  it.each([
    [{ ...ENVELOPE, version: 2 }, 'version'],
    [{ ...ENVELOPE, attempt: 0 }, 'attempt'],
    [{ ...ENVELOPE, deadline_at: 'not-a-date' }, 'deadline_at'],
    [{ ...ENVELOPE, extra: true }, 'unknown'],
    [{ ...ENVELOPE, call_id: '' }, 'call_id'],
  ])('rejects an invalid or unbound envelope: %s', async (candidate, expected) => {
    const handler = vi.fn(async () => ({
      kind: 'succeeded' as const,
      call_id: 'call-1',
      result: null,
    }));
    const registry = new AppRegistry();
    registry.install(manifest(() => ({
      name: 'inspect',
      description: 'managed readonly query',
      readonly: true,
      capabilities: [],
      invoke: async () => ({ ok: true }),
      managed: { declaration: READ_DECLARATION, readonly: handler },
    })));

    await expect(operations(registry).invoke_managed(
      'managed.inspect',
      {},
      candidate as InvocationEnvelopeV1,
      { invoker: 'app' },
    )).rejects.toThrow(expected);
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects nested writes and mutable or malformed returned outcomes mechanically', async () => {
    const registry = new AppRegistry();
    registry.install(manifest(() => ({
      name: 'inspect',
      description: 'managed readonly query',
      readonly: true,
      capabilities: [],
      invoke: async () => ({ ok: true }),
      managed: {
        declaration: READ_DECLARATION,
        readonly: async (_args, envelope) => ({
          kind: 'succeeded',
          call_id: envelope.call_id,
          result: null,
          ops: [{ kind: 'delete', target: 'root' }],
        } as never),
      },
    })));

    await expect(operations(registry).invoke_managed(
      'managed.inspect', {}, ENVELOPE, { invoker: 'app' },
    )).rejects.toThrow(/unknown|ops/);
  });

  it('rejects a readonly receipt bound to another call', async () => {
    const registry = new AppRegistry();
    registry.install(manifest(() => ({
      name: 'inspect', description: 'managed readonly query', readonly: true,
      capabilities: [], invoke: async () => ({ ok: true }),
      managed: {
        declaration: READ_DECLARATION,
        readonly: async () => ({ kind: 'succeeded', call_id: 'other-call', result: null }),
      },
    })));

    await expect(operations(registry).invoke_managed(
      'managed.inspect', {}, ENVELOPE, { invoker: 'app' },
    )).rejects.toThrow(/call_id/);
  });

  it('rejects declaration, implementation, and host inconsistencies at install', () => {
    const cases: AppManifest[] = [
      manifest(() => ({
        name: 'legacy_readonly_is_not_managed', description: 'bad', readonly: true,
        capabilities: [], invoke: async () => ({ ok: true }),
        managed: { declaration: READ_DECLARATION } as never,
      })),
      manifest(() => ({
        name: 'two_lanes', description: 'bad', readonly: true,
        capabilities: [], invoke: async () => ({ ok: true }),
        managed: {
          declaration: READ_DECLARATION,
          readonly: async (_args, envelope) => ({ kind: 'succeeded', call_id: envelope.call_id, result: null }),
          external: {} as never,
        },
      })),
      {
        ...manifest(() => ({
          name: 'child_read', description: 'bad', readonly: true,
          capabilities: [], invoke: async () => ({ ok: true }),
          managed: {
            declaration: READ_DECLARATION,
            readonly: async (_args, envelope) => ({ kind: 'succeeded', call_id: envelope.call_id, result: null }),
          },
        })),
        trust: 'sandboxed',
        host: 'child-process',
      },
    ];

    for (const candidate of cases) {
      const registry = new AppRegistry();
      if (candidate.host === 'child-process') registry.child_host_factory = () => ({}) as never;
      expect(() => registry.install(candidate)).toThrow(AppManifestError);
    }
  });

  it('does not retain mutable declaration or registration aliases after install', async () => {
    const declaration = { ...READ_DECLARATION };
    const original = vi.fn(async (_args: unknown, envelope: InvocationEnvelopeV1) => ({
      kind: 'succeeded' as const, call_id: envelope.call_id, result: { stable: true },
    }));
    const replacement = vi.fn(async (_args: unknown, envelope: InvocationEnvelopeV1) => ({
      kind: 'succeeded' as const, call_id: envelope.call_id, result: { stable: false },
    }));
    const registration = { declaration, readonly: original };
    const command = {
      name: 'inspect', description: 'managed readonly query', readonly: true as const,
      capabilities: [], invoke: async () => ({ ok: true }), managed: registration,
    };
    const registry = new AppRegistry();
    registry.install(manifest(() => command));

    (declaration as { effect: string }).effect = 'external';
    (registration as { readonly: typeof replacement }).readonly = replacement;
    (command as { managed?: unknown }).managed = undefined;

    await expect(operations(registry).invoke_managed(
      'managed.inspect', {}, ENVELOPE, { invoker: 'app' },
    )).resolves.toMatchObject({ receipt: { result: { stable: true } } });
    expect(original).toHaveBeenCalledOnce();
    expect(replacement).not.toHaveBeenCalled();
  });
});
