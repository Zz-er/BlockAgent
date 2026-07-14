import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { PolicyEngine } from '../src/core/policy.js';
import { hashRenderedContent } from '../src/core/renderer.js';
import type { Renderer, TurnRecord, WakeResult } from '../src/core/types.js';
import { MockProvider } from '../src/provider/mock.js';
import {
  AgentRuntime,
  COMMANDS_ONLY_FEEDBACK_BLOCK,
  COMMANDS_ONLY_FEEDBACK_TEXT,
} from '../src/runtime/agent_runtime.js';
import type {
  CommandReceipt,
  CommandReceiptCommitRequestV1,
  ExecutionDriver,
  ExecutionPort,
  GenerationContextProjectionV1,
  InvocationOutcome,
  ObservationCommitPort,
  ObservationCommitRequestV1,
  ProposedTurn,
  ReconciliationOutcome,
} from '../src/runtime/execution_contract.js';
import {
  TestBuilderRegistry,
  TestCommandRegistry,
  TestOperations,
  TestRenderer,
  makeEmptyTree,
} from './fixtures.js';

function wireFixture(
  provider: MockProvider,
  onCommand: () => void,
  execution_driver?: ExecutionDriver,
  renderer?: Renderer,
  observation_commit_port?: ObservationCommitPort,
) {
  const tree = makeEmptyTree();
  const commands = new TestCommandRegistry();
  for (const name of ['work.first', 'work.second']) {
    commands.register(
      name,
      { name, description: name, capabilities: [], invoke: async () => ({ ok: true }) },
      async () => {
        onCommand();
        return { ok: true };
      },
    );
  }
  const policy = new PolicyEngine({ capability_resolver: commands.capabilityResolver() });
  const operations = new TestOperations(tree, policy, commands);
  const builders = new TestBuilderRegistry();
  const runtime = new AgentRuntime({
    operations,
    renderer: renderer ?? new TestRenderer(builders),
    provider,
    registry: builders,
    ...(execution_driver ? { execution_driver } : {}),
    ...(observation_commit_port ? { observation_commit_port } : {}),
  });
  return { runtime, operations };
}

function wire(
  provider: MockProvider,
  onCommand: () => void,
  execution_driver?: ExecutionDriver,
  renderer?: Renderer,
  observation_commit_port?: ObservationCommitPort,
): AgentRuntime {
  return wireFixture(
    provider, onCommand, execution_driver, renderer, observation_commit_port,
  ).runtime;
}

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
    ? true
    : false;
type Assert<T extends true> = T;
type ReconciliationKindsAreExact = Assert<
  Equal<ReconciliationOutcome['kind'], 'receipt' | 'pending' | 'unknown'>
>;

const ADMISSION = {
  kind: 'execution_admission',
  admission_id: 'admission-1',
} as const;

const ORDINARY_WAKE = { kind: 'app_event', source: 'messages', ref: 'admission-1' } as const;

const MANAGED_CALL = { id: 'call-1', name: 'work.first', args: {} } as const;
const MANAGED_ENVELOPE = {
  version: 1,
  objective_id: 'objective-1',
  run_id: 'run-1',
  turn_id: 'turn-1',
  call_id: 'call-1',
  attempt: 1,
  idempotency_key: 'idempotency-1',
  deadline_at: '2026-07-15T00:00:00.000Z',
  fence_token: 'fence-1',
} as const;
const MANAGED_GRANT = {
  call_id: 'call-1',
  policy_epoch: 'epoch-1',
  deadline_at: '2026-07-15T00:00:00.000Z',
  token: 'grant-1',
} as const;
const SUCCEEDED_RECEIPT: CommandReceipt = {
  kind: 'succeeded',
  call_id: 'call-1',
  result: { value: 1 },
};
const OBSERVATION_REQUEST: ObservationCommitRequestV1 = {
  version: 1,
  call_id: 'call-1',
};
const COMMAND_COMMIT_REQUEST: CommandReceiptCommitRequestV1 = {
  version: 1,
  command: { name: 'work.first', args: {} },
  envelope: MANAGED_ENVELOPE,
  receipt: SUCCEEDED_RECEIPT,
};

function readyObservationPort(): ObservationCommitPort {
  return {
    commit_command_receipt: async () => ({
      version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1',
      call_id: 'call-1', command_receipt_event_id: 'event-command-1', journal_seq: 3,
      committed: true,
    }),
    commit_observation: async () => ({
      version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1',
      call_id: 'call-1', observation_event_id: 'event-observation-1', journal_seq: 4,
      committed: true,
    }),
    with_generation_projection: async (run_id, consumer) => {
      const serialized = JSON.stringify({ version: 1, run_id, observations: [] });
      return consumer({
        version: 1,
        run_id,
        serialized,
        serialized_bytes: Buffer.byteLength(serialized),
        sha256: createHash('sha256').update(serialized).digest('hex'),
      });
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}
const REJECTED_RECEIPT: CommandReceipt = {
  kind: 'rejected',
  call_id: 'call-2',
  error: 'remote service rejected the request',
};

class RecordingDriver implements ExecutionDriver {
  readonly admissions: string[] = [];
  readonly proposals: ProposedTurn[] = [];

  async execute_admission(admission_id: string, port: ExecutionPort): Promise<WakeResult> {
    this.admissions.push(admission_id);
    this.proposals.push(await port.generate_turn({
      admission_id,
      run_id: `run:${admission_id}`,
      turn_id: `${admission_id}:1`,
    }));
    return { wake_seq: this.admissions.length, stop_reason: 'completed', turns: 1 };
  }
}

describe('ExecutionPort generation boundary', () => {
  it.each([
    ['mismatched call', () => ({
      version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1',
      call_id: 'other-call', command_receipt_event_id: 'event-command-1', journal_seq: 3,
      committed: true,
    })],
    ['unknown field', () => ({
      version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1',
      call_id: 'call-1', command_receipt_event_id: 'event-command-1', journal_seq: 3,
      committed: true, injected: true,
    })],
    ['accessor', () => {
      const receipt: Record<string, unknown> = {
        version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1',
        command_receipt_event_id: 'event-command-1', journal_seq: 3, committed: true,
      };
      Object.defineProperty(receipt, 'call_id', {
        enumerable: true,
        get: () => 'call-1',
      });
      return receipt;
    }],
    ['non-enumerable field', () => {
      const receipt: Record<string, unknown> = {
        version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1',
        call_id: 'call-1', command_receipt_event_id: 'event-command-1', journal_seq: 3,
        committed: true,
      };
      Object.defineProperty(receipt, 'hidden', { value: true, enumerable: false });
      return receipt;
    }],
  ])('fail-stops generation for a command commit receipt with %s', async (_label, malformed) => {
    const provider = new MockProvider([{}]);
    const port: ObservationCommitPort = {
      ...readyObservationPort(),
      commit_command_receipt: async () => malformed() as never,
    };
    const runtime = wireFixture(provider, () => undefined, undefined, undefined, port).runtime;

    const commit = runtime.commit_command_receipt(COMMAND_COMMIT_REQUEST);
    const generation = runtime.generate_turn({
      admission_id: 'admission-1', run_id: 'run-1', turn_id: 'turn-2',
    });

    await expect(commit).rejects.toThrow(/command commit receipt/);
    await expect(generation).rejects.toThrow(/command commit receipt/);
    expect(provider.turns_consumed).toBe(0);
  });

  it('does not begin the next generation until observation durable commit resolves', async () => {
    const provider = new MockProvider([{}]);
    const pending = deferred<Awaited<ReturnType<ObservationCommitPort['commit_observation']>>>();
    const port: ObservationCommitPort = {
      ...readyObservationPort(),
      commit_observation: () => pending.promise,
    };
    const runtime = wireFixture(provider, () => undefined, undefined, undefined, port).runtime;

    const commit = runtime.commit_observation(OBSERVATION_REQUEST);
    const generation = runtime.generate_turn({
      admission_id: 'admission-1', run_id: 'run-1', turn_id: 'turn-2',
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(provider.turns_consumed).toBe(0);
    pending.resolve({
      version: 1,
      objective_id: 'objective-1',
      run_id: 'run-1',
      turn_id: 'turn-1',
      call_id: 'call-1',
      observation_event_id: 'event-observation-1',
      journal_seq: 4,
      committed: true,
    });

    await expect(commit).resolves.toMatchObject({ call_id: 'call-1', committed: true });
    await expect(generation).resolves.toMatchObject({ kind: 'idle', turn_id: 'turn-2' });
    expect(provider.turns_consumed).toBe(1);
  });

  it('fail-stops generation after observation durable commit rejects', async () => {
    const provider = new MockProvider([{}]);
    const pending = deferred<Awaited<ReturnType<ObservationCommitPort['commit_observation']>>>();
    const port: ObservationCommitPort = {
      ...readyObservationPort(),
      commit_observation: () => pending.promise,
    };
    const runtime = wireFixture(provider, () => undefined, undefined, undefined, port).runtime;

    const commit = runtime.commit_observation(OBSERVATION_REQUEST);
    const generation = runtime.generate_turn({
      admission_id: 'admission-1', run_id: 'run-1', turn_id: 'turn-2',
    });
    pending.reject(new Error('journal datasync failed'));

    await expect(commit).rejects.toThrow('journal datasync failed');
    await expect(generation).rejects.toThrow('journal datasync failed');
    expect(provider.turns_consumed).toBe(0);
  });

  it('fail-stops when the observation port returns a receipt bound to another call', async () => {
    const provider = new MockProvider([{}]);
    const port: ObservationCommitPort = {
      ...readyObservationPort(),
      commit_observation: async () => ({
        version: 1,
        objective_id: 'objective-1',
        run_id: 'run-1',
        turn_id: 'turn-1',
        call_id: 'other-call',
        observation_event_id: 'event-observation-1',
        journal_seq: 4,
        committed: true,
      }),
    };
    const runtime = wireFixture(provider, () => undefined, undefined, undefined, port).runtime;

    const commit = runtime.commit_observation(OBSERVATION_REQUEST);
    const generation = runtime.generate_turn({
      admission_id: 'admission-1', run_id: 'run-1', turn_id: 'turn-2',
    });

    await expect(commit).rejects.toThrow('observation commit receipt binding mismatch');
    await expect(generation).rejects.toThrow('observation commit receipt binding mismatch');
    expect(provider.turns_consumed).toBe(0);
  });

  it('returns ordered proposed calls without executing command handlers', async () => {
    let executions = 0;
    const provider = new MockProvider([
      {
        tool_calls: [
          { id: 'call-1', name: 'work.first', args: { order: 1 } },
          { id: 'call-2', name: 'work.second', args: { order: 2 } },
        ],
      },
    ]);
    const runtime = wire(
      provider,
      () => {
        executions += 1;
      },
    );

    const turn = await runtime.generate_turn({
      turn_id: 'turn-1', admission_id: 'admission-1', run_id: 'legacy:admission-1',
    });

    expect(turn).toMatchObject({
      kind: 'calls',
      turn_id: 'turn-1',
      calls: [
        { id: 'call-1', name: 'work.first', args: { order: 1 } },
        { id: 'call-2', name: 'work.second', args: { order: 2 } },
      ],
    });
    expect(executions).toBe(0);
    const rendered = provider.last_prompt?.segments.map((segment) =>
      typeof segment.rendered === 'string' ? segment.rendered : '').join('\n') ?? '';
    expect(rendered).not.toContain('managed:observation_projection');
  });

  it('returns idle when generation proposes no calls or final text', async () => {
    const runtime = wire(new MockProvider([{}]), () => undefined);

    await expect(
      runtime.generate_turn({
        turn_id: 'turn-idle', admission_id: 'admission-1', run_id: 'legacy:admission-1',
      }),
    ).resolves.toMatchObject({ kind: 'idle', turn_id: 'turn-idle' });
  });

  it('returns plain provider text as a final candidate', async () => {
    const runtime = wire(new MockProvider([{ text: 'candidate response' }]), () => undefined);

    await expect(
      runtime.generate_turn({
        turn_id: 'turn-final', admission_id: 'admission-1', run_id: 'legacy:admission-1',
      }),
    ).resolves.toMatchObject({
      kind: 'final_candidate',
      turn_id: 'turn-final',
      text: 'candidate response',
    });
  });

  it('returns only the approved public calls proposal for mixed provider output', async () => {
    const runtime = wire(
      new MockProvider([{
        tool_calls: [{ id: 'call-1', name: 'work.first', args: {} }],
        text: 'must not become a final candidate',
      }]),
      () => undefined,
    );

    const turn = await runtime.generate_turn({
      turn_id: 'turn-mixed',
      admission_id: 'admission-1',
      run_id: 'legacy:admission-1',
    });

    expect(turn).toMatchObject({
      kind: 'calls',
      calls: [{ id: 'call-1', name: 'work.first', args: {} }],
    });
    expect(Object.keys(turn).sort()).toEqual(['calls', 'kind', 'telemetry', 'turn_id']);
    expect(turn).not.toHaveProperty('final_candidate');
    expect(turn).not.toHaveProperty('protocol_violation');
  });

  it('keeps mixed-output commands-only correction in the legacy adapter', async () => {
    let executions = 0;
    const provider = new MockProvider([
      {
        tool_calls: [{ id: 'call-1', name: 'work.first', args: {} }],
        text: 'legacy disallowed text',
      },
      {},
    ]);
    const { runtime, operations } = wireFixture(
      provider,
      () => {
        executions += 1;
      },
    );
    await operations.apply(
      [{
        kind: 'create',
        parent: runtime.root,
        block: {
          id: 'seed-commands-only-feedback',
          name: COMMANDS_ONLY_FEEDBACK_BLOCK,
          children: [],
          content_text: null,
          content_blob: null,
        },
      }],
      { invoker: 'app', trust: 'trusted' },
    );
    const endedBy: string[] = [];
    runtime.onTurn((turn) => endedBy.push(turn.ended_by));

    await runtime.on_wake({ kind: 'app_event', source: 'legacy' });

    expect(executions).toBe(1);
    expect(endedBy).toEqual(['disallowed_text', 'idle']);
    const correctivePrompt = provider.last_prompt?.segments
      .map((segment) => typeof segment.rendered === 'string' ? segment.rendered : '')
      .join('\n') ?? '';
    expect(correctivePrompt).toContain(COMMANDS_ONLY_FEEDBACK_BLOCK);
    expect(correctivePrompt).toContain(COMMANDS_ONLY_FEEDBACK_TEXT);
  });

  it('returns send_failed instead of executing or throwing on provider failure', async () => {
    let executions = 0;
    const runtime = wire(new MockProvider([]), () => {
      executions += 1;
    });

    await expect(
      runtime.generate_turn({
        turn_id: 'turn-failed', admission_id: 'admission-1', run_id: 'legacy:admission-1',
      }),
    ).resolves.toMatchObject({
      kind: 'send_failed',
      turn_id: 'turn-failed',
      error: expect.stringContaining('script exhausted'),
    });
    expect(executions).toBe(0);
  });
});

describe('managed execution outcome contracts', () => {
  it('expresses definitive receipts, uncertain dispatch, and fail-closed reconciliation', () => {
    const kindsAreExact: ReconciliationKindsAreExact = true;
    const invocationOutcomes: InvocationOutcome[] = [
      { kind: 'receipt', receipt: SUCCEEDED_RECEIPT },
      { kind: 'receipt', receipt: REJECTED_RECEIPT },
      { kind: 'uncertain', reason: 'transport outcome unavailable', safe_to_retry: false },
    ];
    const reconciliationOutcomes: ReconciliationOutcome[] = [
      { kind: 'receipt', receipt: SUCCEEDED_RECEIPT },
      { kind: 'pending', safe_to_retry: false },
      {
        kind: 'unknown',
        reason: 'adapter record not found; dispatch status unavailable',
        safe_to_retry: false,
      },
    ];

    expect(invocationOutcomes.map((outcome) => outcome.kind)).toEqual([
      'receipt',
      'receipt',
      'uncertain',
    ]);
    expect(kindsAreExact).toBe(true);
    expect(reconciliationOutcomes.map((outcome) => outcome.kind)).toEqual([
      'receipt',
      'pending',
      'unknown',
    ]);
    expect(reconciliationOutcomes[2]).toEqual({
      kind: 'unknown',
      reason: 'adapter record not found; dispatch status unavailable',
      safe_to_retry: false,
    });
  });

  it('rejects every managed command placeholder instead of running a legacy adapter', async () => {
    const runtime = wire(new MockProvider([{}]), () => undefined);
    const calls = [
      runtime.authorize_command(MANAGED_CALL, MANAGED_ENVELOPE),
      runtime.execute_command(MANAGED_CALL, MANAGED_ENVELOPE, MANAGED_GRANT),
      runtime.reconcile_command(MANAGED_CALL, MANAGED_ENVELOPE),
      runtime.commit_observation(OBSERVATION_REQUEST),
    ];

    const outcomes = await Promise.allSettled(calls);

    expect(outcomes).toHaveLength(4);
    for (const outcome of outcomes) {
      expect(outcome.status).toBe('rejected');
      if (outcome.status === 'rejected') {
        expect(outcome.reason).toMatchObject({
          message: 'managed command execution adapters are not available in Core',
        });
      }
    }
  });

  it('delegates managed authorization, execution, and reconciliation to the composition adapter', async () => {
    const calls: string[] = [];
    const adapter = {
      authorize: async () => {
        calls.push('authorize');
        return { kind: 'allowed' as const, grant: MANAGED_GRANT };
      },
      execute: async () => {
        calls.push('execute');
        return { kind: 'receipt' as const, receipt: SUCCEEDED_RECEIPT };
      },
      reconcile: async () => {
        calls.push('reconcile');
        return { kind: 'receipt' as const, receipt: SUCCEEDED_RECEIPT };
      },
    };
    const fixture = wireFixture(new MockProvider([{}]), () => undefined);
    const runtime = new AgentRuntime({
      operations: fixture.operations,
      renderer: new TestRenderer(new TestBuilderRegistry()),
      provider: new MockProvider([{}]),
      registry: new TestBuilderRegistry(),
      // The adapter is deliberately composition-owned; Core only delegates to it.
      managed_execution_adapter: adapter,
    });

    await expect(runtime.authorize_command(MANAGED_CALL, MANAGED_ENVELOPE)).resolves.toEqual({ kind: 'allowed', grant: MANAGED_GRANT });
    await expect(runtime.execute_command(MANAGED_CALL, MANAGED_ENVELOPE, MANAGED_GRANT)).resolves.toEqual({ kind: 'receipt', receipt: SUCCEEDED_RECEIPT });
    await expect(runtime.reconcile_command(MANAGED_CALL, MANAGED_ENVELOPE)).resolves.toEqual({ kind: 'receipt', receipt: SUCCEEDED_RECEIPT });
    expect(calls).toEqual(['authorize', 'execute', 'reconcile']);
  });

  it('persists the exact managed generation prompt before committing its context reference', async () => {
    const written: Buffer[] = [];
    let committed: import('../src/runtime/execution_contract.js').GenerationContextCommitV1 | undefined;
    const driver: ExecutionDriver = {
      execute_admission: async (admission_id, port) => {
        await port.generate_turn({
          admission_id,
          run_id: 'run-context',
          turn_id: 'turn-context',
          commit_context: async (context) => { committed = context; },
        });
        return { wake_seq: 1, stop_reason: 'completed', turns: 1 };
      },
    };
    const fixture = wireFixture(new MockProvider([{}]), () => undefined);
    const runtime = new AgentRuntime({
      operations: fixture.operations,
      renderer: new TestRenderer(new TestBuilderRegistry()),
      provider: new MockProvider([{}]),
      registry: new TestBuilderRegistry(),
      execution_driver: driver,
      observation_commit_port: readyObservationPort(),
      context_blob_writer: {
        put: async (bytes) => {
          written.push(Buffer.from(bytes));
          return {
            sha256: createHash('sha256').update(bytes).digest('hex'),
            length: bytes.byteLength,
          };
        },
      },
    });

    await runtime.on_wake(ADMISSION);

    expect(written).toHaveLength(1);
    expect(committed).toMatchObject({ run_id: 'run-context', turn_id: 'turn-context', content_bytes: written[0]!.byteLength });
  });
});

describe('ExecutionDriver delegation', () => {
  it('prepares the bound Journal projection and injects it into prompt hashes and bytes', async () => {
    const driver = new RecordingDriver();
    const provider = new MockProvider([{}]);
    const prepared: string[] = [];
    const projection = JSON.stringify({
      version: 1,
      run_id: 'run:admission-1',
      observations: [{ call_id: 'call-previous', receipt: { kind: 'succeeded' } }],
    });
    const observationPort = {
      ...readyObservationPort(),
      commit_observation: async () => ({
        version: 1 as const,
        objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', call_id: 'call-1',
        observation_event_id: 'event-observation-1', journal_seq: 4, committed: true as const,
      }),
      with_generation_projection: async <T>(
        run_id: string,
        consumer: (value: GenerationContextProjectionV1) => Promise<T>,
      ) => {
        prepared.push(run_id);
        return consumer({
          version: 1 as const,
          run_id,
          serialized: projection,
          serialized_bytes: Buffer.byteLength(projection),
          sha256: createHash('sha256').update(projection).digest('hex'),
        });
      },
    };
    const runtime = wireFixture(
      provider, () => undefined, driver, undefined, observationPort,
    ).runtime;

    const result = await runtime.on_wake(ADMISSION);

    expect(result.turns).toBe(1);
    expect(prepared).toEqual(['run:admission-1']);
    const rendered = provider.last_prompt?.segments.map((segment) =>
      typeof segment.rendered === 'string'
        ? segment.rendered
        : segment.rendered.map((part) => part.value).join('')).join('\n') ?? '';
    expect(rendered).toContain('managed:observation_projection');
    expect(rendered).toContain('call-previous');
    expect(provider.last_prompt?.snapshot_hash).not.toBe(makeEmptyTree().snapshot().hash);
    expect(provider.last_prompt?.segment_hashes.get('volatile')).toMatch(/^[a-f0-9]{64}$/);
    const proposal = driver.proposals[0]!;
    expect(proposal.telemetry.snapshot_hash).toBe(provider.last_prompt?.snapshot_hash);
    expect(proposal.telemetry.segment_hashes.volatile)
      .toBe(provider.last_prompt?.segment_hashes.get('volatile'));
    const volatile = provider.last_prompt?.segments.find((segment) => segment.tier === 'volatile');
    expect(volatile).toBeDefined();
    expect(provider.last_prompt?.segment_hashes.get('volatile'))
      .toBe(hashRenderedContent(volatile!.rendered));
    expect(hashRenderedContent('same'))
      .not.toBe(hashRenderedContent([{ type: 'text', value: 'same' }]));
    const volatileBytes = typeof volatile?.rendered === 'string'
      ? Buffer.byteLength(volatile.rendered)
      : Buffer.byteLength(JSON.stringify(volatile?.rendered ?? []));
    expect(proposal.telemetry.per_tier_bytes.volatile).toBe(volatileBytes);
  });

  it('fails closed before provider use when managed generation has no observation port', async () => {
    const driver = new RecordingDriver();
    const provider = new MockProvider([{}]);
    const runtime = wire(provider, () => undefined, driver);

    await expect(runtime.on_wake(ADMISSION)).rejects.toThrow(
      'managed generation requires an observation commit port',
    );
    expect(provider.turns_consumed).toBe(0);
  });

  it('does not consume the provider when recovered Journal readiness rejects', async () => {
    const driver = new RecordingDriver();
    const provider = new MockProvider([{}]);
    const observationPort = {
      ...readyObservationPort(),
      commit_observation: async () => { throw new Error('unused'); },
      with_generation_projection: async () => {
        throw new Error('durable command receipt call-1 has no observation');
      },
    };
    const runtime = wireFixture(
      provider, () => undefined, driver, undefined, observationPort,
    ).runtime;

    await expect(runtime.on_wake(ADMISSION)).rejects.toThrow(
      'durable command receipt call-1 has no observation',
    );
    expect(provider.turns_consumed).toBe(0);
  });

  it('gives Kernel mode the proposal without entering the legacy command loop', async () => {
    let executions = 0;
    const driver = new RecordingDriver();
    const provider = new MockProvider([
      { tool_calls: [{ id: 'call-1', name: 'work.first', args: { order: 1 } }] },
      {},
    ]);
    const runtime = wire(provider, () => {
      executions += 1;
    }, driver, undefined, readyObservationPort());

    await expect(runtime.on_wake(ADMISSION)).resolves.toEqual({
      wake_seq: 1,
      stop_reason: 'completed',
      turns: 1,
    });

    expect(driver.admissions).toEqual(['admission-1']);
    expect(driver.proposals).toMatchObject([
      {
        kind: 'calls',
        turn_id: 'admission-1:1',
        calls: [{ id: 'call-1', name: 'work.first', args: { order: 1 } }],
      },
    ]);
    expect(executions).toBe(0);
    expect(provider.turns_consumed).toBe(1);
  });

  it('coalesces re-entrant wakes by durable admission ID and resolves every waiter', async () => {
    const driver = new RecordingDriver();
    const runtime = wire(
      new MockProvider([{}, {}]), () => undefined, driver, undefined, readyObservationPort(),
    );
    const pending: Array<Promise<WakeResult>> = [];
    const originalExecute = driver.execute_admission.bind(driver);
    driver.execute_admission = async (admission_id, port) => {
      if (driver.admissions.length === 0) {
        pending.push(runtime.on_wake({ ...ADMISSION, admission_id: 'admission-2' }));
        pending.push(runtime.on_wake({ ...ADMISSION, admission_id: 'admission-3' }));
      }
      return originalExecute(admission_id, port);
    };

    const outer = await runtime.on_wake(ADMISSION);
    const waiterResults = await Promise.all(pending);

    expect(driver.admissions).toEqual(['admission-1', 'admission-3']);
    expect(outer).toEqual({ wake_seq: 1, stop_reason: 'completed', turns: 1 });
    expect(waiterResults).toEqual([
      { wake_seq: 2, stop_reason: 'completed', turns: 1 },
      { wake_seq: 2, stop_reason: 'completed', turns: 1 },
    ]);
  });

  it('fails closed for an ordinary wake instead of reinterpreting its opaque ref', async () => {
    const driver = new RecordingDriver();
    const provider = new MockProvider([{}]);
    const runtime = wire(provider, () => undefined, driver);

    await expect(runtime.on_wake(ORDINARY_WAKE)).rejects.toThrow(
      'managed execution requires an explicit execution_admission event',
    );

    expect(driver.admissions).toEqual([]);
    expect(provider.turns_consumed).toBe(0);
    expect(runtime.state).toEqual({ kind: 'idle' });
  });

  it('fails closed when an execution admission has no durable ID', async () => {
    const driver = new RecordingDriver();
    const runtime = wire(new MockProvider([{}]), () => undefined, driver);

    await expect(
      runtime.on_wake({ kind: 'execution_admission', admission_id: '' }),
    ).rejects.toThrow('execution_admission.admission_id must be a non-empty string');

    expect(driver.admissions).toEqual([]);
    expect(runtime.state).toEqual({ kind: 'idle' });
  });

  it('restores idle and rejects without emitting a terminal when the driver fails', async () => {
    const failure = new Error('driver failed before durable terminal');
    const driver: ExecutionDriver = {
      execute_admission: async () => {
        throw failure;
      },
    };
    const runtime = wire(new MockProvider([{}]), () => undefined, driver);
    const turns: TurnRecord[] = [];
    runtime.onTurn((turn) => turns.push(turn));

    await expect(runtime.on_wake(ADMISSION)).rejects.toBe(failure);

    expect(runtime.state).toEqual({ kind: 'idle' });
    expect(turns).toEqual([]);
  });

  it('restores idle and emits no terminal when managed rendering fails', async () => {
    const renderFailure = new Error('managed render failed');
    const renderer: Renderer = {
      render: async () => {
        throw renderFailure;
      },
    };
    const driver = new RecordingDriver();
    const provider = new MockProvider([{}]);
    const runtime = wire(provider, () => undefined, driver, renderer, readyObservationPort());
    const turns: TurnRecord[] = [];
    runtime.onTurn((turn) => turns.push(turn));

    await expect(runtime.on_wake(ADMISSION)).rejects.toBe(renderFailure);

    expect(runtime.state).toEqual({ kind: 'idle' });
    expect(turns).toEqual([]);
    expect(provider.turns_consumed).toBe(0);
  });
});
