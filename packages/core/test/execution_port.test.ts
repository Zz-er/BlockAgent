import { describe, expect, it } from 'vitest';

import { PolicyEngine } from '../src/core/policy.js';
import type { TurnRecord, WakeResult } from '../src/core/types.js';
import { MockProvider } from '../src/provider/mock.js';
import { AgentRuntime } from '../src/runtime/agent_runtime.js';
import type {
  ExecutionDriver,
  ExecutionPort,
  ProposedTurn,
} from '../src/runtime/execution_contract.js';
import {
  TestBuilderRegistry,
  TestCommandRegistry,
  TestOperations,
  TestRenderer,
  makeEmptyTree,
} from './fixtures.js';

function wire(
  provider: MockProvider,
  onCommand: () => void,
  execution_driver?: ExecutionDriver,
): AgentRuntime {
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
  return new AgentRuntime({
    operations,
    renderer: new TestRenderer(builders),
    provider,
    registry: builders,
    ...(execution_driver ? { execution_driver } : {}),
  });
}

const WAKE = {
  kind: 'app_event',
  source: 'objective_adapter',
  ref: 'admission-1',
} as const;

class RecordingDriver implements ExecutionDriver {
  readonly admissions: string[] = [];
  readonly proposals: ProposedTurn[] = [];

  async execute_admission(admission_id: string, port: ExecutionPort): Promise<WakeResult> {
    this.admissions.push(admission_id);
    this.proposals.push(await port.generate_turn({
      admission_id,
      turn_id: `${admission_id}:1`,
    }));
    return { wake_seq: this.admissions.length, stop_reason: 'completed', turns: 1 };
  }
}

describe('ExecutionPort generation boundary', () => {
  it('returns ordered proposed calls without executing command handlers', async () => {
    let executions = 0;
    const runtime = wire(
      new MockProvider([
        {
          tool_calls: [
            { id: 'call-1', name: 'work.first', args: { order: 1 } },
            { id: 'call-2', name: 'work.second', args: { order: 2 } },
          ],
        },
      ]),
      () => {
        executions += 1;
      },
    );

    const turn = await runtime.generate_turn({ turn_id: 'turn-1', admission_id: 'admission-1' });

    expect(turn).toMatchObject({
      kind: 'calls',
      turn_id: 'turn-1',
      calls: [
        { id: 'call-1', name: 'work.first', args: { order: 1 } },
        { id: 'call-2', name: 'work.second', args: { order: 2 } },
      ],
    });
    expect(executions).toBe(0);
  });

  it('returns idle when generation proposes no calls or final text', async () => {
    const runtime = wire(new MockProvider([{}]), () => undefined);

    await expect(
      runtime.generate_turn({ turn_id: 'turn-idle', admission_id: 'admission-1' }),
    ).resolves.toMatchObject({ kind: 'idle', turn_id: 'turn-idle' });
  });

  it('returns plain provider text as a final candidate', async () => {
    const runtime = wire(new MockProvider([{ text: 'candidate response' }]), () => undefined);

    await expect(
      runtime.generate_turn({ turn_id: 'turn-final', admission_id: 'admission-1' }),
    ).resolves.toMatchObject({
      kind: 'final_candidate',
      turn_id: 'turn-final',
      text: 'candidate response',
    });
  });

  it('returns send_failed instead of executing or throwing on provider failure', async () => {
    let executions = 0;
    const runtime = wire(new MockProvider([]), () => {
      executions += 1;
    });

    await expect(
      runtime.generate_turn({ turn_id: 'turn-failed', admission_id: 'admission-1' }),
    ).resolves.toMatchObject({
      kind: 'send_failed',
      turn_id: 'turn-failed',
      error: expect.stringContaining('script exhausted'),
    });
    expect(executions).toBe(0);
  });
});

describe('ExecutionDriver delegation', () => {
  it('gives Kernel mode the proposal without entering the legacy command loop', async () => {
    let executions = 0;
    const driver = new RecordingDriver();
    const provider = new MockProvider([
      { tool_calls: [{ id: 'call-1', name: 'work.first', args: { order: 1 } }] },
      {},
    ]);
    const runtime = wire(provider, () => {
      executions += 1;
    }, driver);

    await expect(runtime.on_wake(WAKE)).resolves.toEqual({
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
    const runtime = wire(new MockProvider([{}, {}]), () => undefined, driver);
    const pending: Array<Promise<WakeResult>> = [];
    const originalExecute = driver.execute_admission.bind(driver);
    driver.execute_admission = async (admission_id, port) => {
      if (driver.admissions.length === 0) {
        pending.push(runtime.on_wake({ ...WAKE, ref: 'admission-2' }));
        pending.push(runtime.on_wake({ ...WAKE, ref: 'admission-3' }));
      }
      return originalExecute(admission_id, port);
    };

    const outer = await runtime.on_wake(WAKE);
    const waiterResults = await Promise.all(pending);

    expect(driver.admissions).toEqual(['admission-1', 'admission-3']);
    expect(outer).toEqual({ wake_seq: 1, stop_reason: 'completed', turns: 1 });
    expect(waiterResults).toEqual([
      { wake_seq: 2, stop_reason: 'completed', turns: 1 },
      { wake_seq: 2, stop_reason: 'completed', turns: 1 },
    ]);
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

    await expect(runtime.on_wake(WAKE)).rejects.toBe(failure);

    expect(runtime.state).toEqual({ kind: 'idle' });
    expect(turns).toEqual([]);
  });
});
