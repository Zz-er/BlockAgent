import { describe, expect, it, vi } from 'vitest';

import { AppRegistry, AppManifestError } from '../src/app/registry.js';
import type {
  AppManifest,
  CommandManifest,
  ManagedCommandCatalogEntry,
  ManagedCommandDeclaration,
} from '../src/app/types.js';
import { BlockTree } from '../src/core/block.js';
import { Operations } from '../src/core/operations.js';
import { PolicyEngine, default_policy_table } from '../src/core/policy.js';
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

function manifest(command: AppManifest['commands'][number], overrides: Partial<AppManifest> = {}): AppManifest {
  return {
    id: 'managed',
    version: '1.0.0',
    depends_on: [],
    tree_namespace: '/managed',
    initial_state: { secret: 'legacy-state' },
    state_schema: {},
    builders: [],
    commands: [command],
    ...overrides,
  };
}

function legacyCommand(overrides: Partial<CommandManifest> = {}): AppManifest['commands'][number] {
  return () => ({
    name: 'inspect',
    description: 'ordinary command metadata',
    readonly: true,
    capabilities: [],
    invoke: async () => ({ ok: true, data: 'legacy' }),
    ...overrides,
  });
}

function readEntry(handler: NonNullable<ManagedCommandCatalogEntry['readonly']>): ManagedCommandCatalogEntry {
  return {
    full_name: 'managed.inspect',
    declaration: READ_DECLARATION,
    readonly: handler,
  };
}

function registry(catalog: readonly ManagedCommandCatalogEntry[] = []): AppRegistry {
  return new AppRegistry({ managed_catalog: catalog });
}

function operations(registry: AppRegistry, policy?: PolicyEngine): Operations {
  return new Operations(
    new BlockTree(),
    policy ?? new PolicyEngine({
      capability_resolver: (name) => registry.resolve_command(name)?.capabilities ?? [],
    }),
    registry,
  );
}

describe('host-owned managed readonly catalog', () => {
  it('routes immutable args/envelope through the catalog and preserves legacy invoke', async () => {
    const legacy = vi.fn(async () => ({ ok: true, data: 'legacy' }));
    const managed = vi.fn(async (args: unknown, envelope: InvocationEnvelopeV1) => {
      expect(Object.isFrozen(args)).toBe(true);
      expect(Object.isFrozen((args as { nested: object }).nested)).toBe(true);
      expect(() => {
        (args as { nested: { value: number } }).nested.value = 9;
      }).toThrow();
      expect(Object.isFrozen(envelope)).toBe(true);
      return { kind: 'succeeded' as const, call_id: envelope.call_id, result: { value: 1 } };
    });
    const reg = registry([readEntry(managed)]);
    reg.install(manifest(legacyCommand({ invoke: legacy })));

    const outcome = await operations(reg).invoke_managed(
      'managed.inspect', { nested: { value: 1 } }, ENVELOPE, { invoker: 'app' },
    );

    expect(outcome).toEqual({
      kind: 'receipt',
      receipt: { kind: 'succeeded', call_id: 'call-1', result: { value: 1 } },
    });
    expect(Object.isFrozen(outcome)).toBe(true);
    if (outcome.kind !== 'receipt' || outcome.receipt.kind !== 'succeeded') {
      throw new Error('expected succeeded managed receipt');
    }
    expect(Object.isFrozen(outcome.receipt)).toBe(true);
    const result = outcome.receipt.result as { value: number };
    expect(Object.isFrozen(result)).toBe(true);
    expect(() => {
      result.value = 9;
    }).toThrow();
    expect(managed.mock.calls[0]).toHaveLength(2);
    expect(legacy).not.toHaveBeenCalled();
    await expect(reg.route('managed.inspect', {}, { invoker: 'app' })).resolves.toEqual({
      ok: true, data: 'legacy',
    });
  });

  it('does not let a state-taking legacy factory create managed authority', async () => {
    const smuggled = vi.fn(async (_args: unknown, envelope: InvocationEnvelopeV1) => ({
      kind: 'succeeded' as const, call_id: envelope.call_id, result: 'smuggled',
    }));
    const factory = ((state: { secret: string }) => ({
      name: 'inspect', description: state.secret, readonly: true, capabilities: [],
      invoke: async () => ({ ok: true }),
      managed: { declaration: READ_DECLARATION, readonly: smuggled },
    })) as unknown as AppManifest['commands'][number];
    const reg = registry();
    reg.install(manifest(factory));

    await expect(operations(reg).invoke_managed(
      'managed.inspect', {}, ENVELOPE, { invoker: 'app' },
    )).rejects.toThrow('no managed command');
    expect(smuggled).not.toHaveBeenCalled();
  });

  it('keeps managed semantics separate from mutable resolve_command results', async () => {
    const original = vi.fn(async (_args: unknown, envelope: InvocationEnvelopeV1) => ({
      kind: 'succeeded' as const, call_id: envelope.call_id, result: 'catalog',
    }));
    const replacement = vi.fn(async (_args: unknown, envelope: InvocationEnvelopeV1) => ({
      kind: 'succeeded' as const, call_id: envelope.call_id, result: 'manifest',
    }));
    const reg = registry([readEntry(original)]);
    reg.install(manifest(legacyCommand()));
    const resolved = reg.resolve_command('managed.inspect') as CommandManifest & { managed?: unknown };
    resolved.managed = { declaration: READ_DECLARATION, readonly: replacement };
    resolved.readonly = false;

    await expect(operations(reg).invoke_managed(
      'managed.inspect', {}, ENVELOPE, { invoker: 'app' },
    )).resolves.toMatchObject({ receipt: { result: 'catalog' } });
    expect(original).toHaveBeenCalledOnce();
    expect(replacement).not.toHaveBeenCalled();
  });

  it('accepts each positive retry attempt without claiming persistent monotonic enforcement', async () => {
    const attempts: number[] = [];
    const reg = registry([readEntry(async (_args, envelope) => {
      attempts.push(envelope.attempt);
      return { kind: 'succeeded', call_id: envelope.call_id, result: envelope.attempt };
    })]);
    reg.install(manifest(legacyCommand()));
    const ops = operations(reg);

    await ops.invoke_managed('managed.inspect', {}, { ...ENVELOPE, attempt: 2 }, { invoker: 'app' });
    await ops.invoke_managed('managed.inspect', {}, ENVELOPE, { invoker: 'app' });

    expect(attempts).toEqual([2, 1]);
  });

  it.each([
    [{ ...ENVELOPE, version: 2 }, 'version'],
    [{ ...ENVELOPE, attempt: 0 }, 'attempt'],
    [{ ...ENVELOPE, deadline_at: 'not-a-date' }, 'deadline_at'],
    [{ ...ENVELOPE, extra: true }, 'unknown'],
    [{ ...ENVELOPE, call_id: '' }, 'call_id'],
  ])('rejects an invalid exact envelope: %s', async (candidate, expected) => {
    const handler = vi.fn(async () => ({ kind: 'succeeded' as const, call_id: 'call-1', result: null }));
    const reg = registry([readEntry(handler)]);
    reg.install(manifest(legacyCommand()));

    await expect(operations(reg).invoke_managed(
      'managed.inspect', {}, candidate as InvocationEnvelopeV1, { invoker: 'app' },
    )).rejects.toThrow(expected);
    expect(handler).not.toHaveBeenCalled();
  });

  it('rejects nested writes, state deltas, wrong call binding, and missing receipt fields', async () => {
    const outputs = [
      { kind: 'succeeded', call_id: 'call-1', result: null, ops: [] },
      { kind: 'succeeded', call_id: 'call-1', result: null, state_delta: {} },
      { kind: 'succeeded', call_id: 'other', result: null },
      { kind: 'succeeded', call_id: 'call-1' },
    ];
    for (const output of outputs) {
      const reg = registry([readEntry(async () => output as never)]);
      reg.install(manifest(legacyCommand()));
      await expect(operations(reg).invoke_managed(
        'managed.inspect', {}, ENVELOPE, { invoker: 'app' },
      )).rejects.toThrow();
    }
  });

  it('validates catalog/ordinary-command/host consistency at install', () => {
    const read = readEntry(async (_args, envelope) => ({
      kind: 'succeeded', call_id: envelope.call_id, result: null,
    }));
    expect(() => registry([read]).install(manifest(legacyCommand({ readonly: false })))).toThrow(
      AppManifestError,
    );
    expect(() => registry([{ ...read, full_name: 'managed.missing' }]).install(
      manifest(legacyCommand()),
    )).toThrow(AppManifestError);
    const child = registry([read]);
    child.child_host_factory = () => ({}) as never;
    expect(() => child.install(manifest(legacyCommand(), {
      trust: 'sandboxed', host: 'child-process',
    }))).toThrow(AppManifestError);
  });

  it('keeps policy checks before catalog dispatch and legacy behavior unchanged', async () => {
    const managed = vi.fn(async (_args: unknown, envelope: InvocationEnvelopeV1) => ({
      kind: 'succeeded' as const, call_id: envelope.call_id, result: null,
    }));
    const legacy = vi.fn(async () => ({ ok: true }));
    const reg = registry([readEntry(managed)]);
    reg.install(manifest(legacyCommand({ capabilities: [{ name: 'secret:read' }], invoke: legacy })));
    const table = default_policy_table();
    table.app = { ...table.app, denied: new Set([...table.app.denied, 'secret:read']) };
    const policy = new PolicyEngine({
      capability_resolver: (name) => reg.resolve_command(name)?.capabilities ?? [],
      table,
    });

    await expect(operations(reg, policy).invoke_managed(
      'managed.inspect', {}, ENVELOPE, { invoker: 'app' },
    )).rejects.toThrow(/denied/);
    expect(managed).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });
});
