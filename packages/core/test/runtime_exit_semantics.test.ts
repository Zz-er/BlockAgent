import { describe, expect, it } from 'vitest';

import type { CommandManifest } from '../src/app/types.js';
import { PolicyEngine } from '../src/core/policy.js';
import { MockProvider } from '../src/provider/mock.js';
import {
  AgentRuntime,
  COMMANDS_ONLY_FEEDBACK_TEXT,
} from '../src/runtime/agent_runtime.js';
import {
  TestBuilderRegistry,
  TestCommandRegistry,
  TestOperations,
  TestRenderer,
  makeEmptyTree,
} from './fixtures.js';

const WAKE = {
  kind: 'app_event',
  source: 'messages',
  reason: 'message_arrived',
  ref: 'm1',
} as const;

function wire(
  provider: MockProvider,
  install: (registry: TestCommandRegistry) => void,
  maxTurnsPerWake?: number,
) {
  const tree = makeEmptyTree();
  const registry = new TestCommandRegistry();
  install(registry);
  const policy = new PolicyEngine({ capability_resolver: registry.capabilityResolver() });
  const operations = new TestOperations(tree, policy, registry);
  const builders = new TestBuilderRegistry();
  const renderer = new TestRenderer(builders);
  const runtime = new AgentRuntime({
    operations,
    renderer,
    provider,
    registry: builders,
    ...(maxTurnsPerWake === undefined ? {} : { max_turns_per_wake: maxTurnsPerWake }),
  });
  return { runtime, operations, builders, renderer };
}

async function seedRuntimeBlocks(
  runtime: AgentRuntime,
  operations: TestOperations,
  builders: TestBuilderRegistry,
): Promise<void> {
  for (const builder of builders.list_builders()) {
    for (const name of builder.outputs) {
      await operations.apply(
        [{
          kind: 'create',
          parent: runtime.root,
          block: {
            id: `seed-${name}`,
            name,
            children: [],
            content_text: null,
            content_blob: null,
          },
        }],
        { invoker: 'app', trust: 'trusted' },
      );
    }
  }
}

function renderedText(segments: ReadonlyArray<{ rendered: string | unknown[] }>): string {
  return segments
    .map((segment) => (typeof segment.rendered === 'string' ? segment.rendered : ''))
    .join('\n');
}

describe('deterministic legacy runtime exits', () => {
  it.each([
    ['reply', undefined],
    ['yield', 'yield'],
  ] as const)('does not execute calls after a terminal %s command', async (_name, endTurnKind) => {
    let destructiveCalls = 0;
    const provider = new MockProvider([
      {
        tool_calls: [
          { id: 'terminal', name: 'done.stop', args: {} },
          { id: 'destructive', name: 'danger.destroy', args: {} },
        ],
      },
    ]);
    const { runtime } = wire(provider, (registry) => {
      const terminal: CommandManifest = {
        name: 'stop',
        description: 'End this turn.',
        invoke: async () => ({ ok: true }),
      };
      registry.register('done.stop', terminal, async () => ({
        ok: true,
        end_turn: true,
        ...(endTurnKind === undefined ? {} : { end_turn_kind: endTurnKind }),
      }));
      const destructive: CommandManifest = {
        name: 'destroy',
        description: 'Record an irreversible side effect.',
        invoke: async () => ({ ok: true }),
      };
      registry.register('danger.destroy', destructive, async () => {
        destructiveCalls += 1;
        return { ok: true };
      });
    });

    await runtime.on_wake(WAKE);

    expect(destructiveCalls).toBe(0);
  });

  it('returns max_turns when the wake exhausts its turn budget', async () => {
    const provider = new MockProvider([
      { tool_calls: [{ id: 'work', name: 'work.once', args: {} }] },
    ]);
    const { runtime } = wire(provider, (registry) => {
      const manifest: CommandManifest = {
        name: 'once',
        description: 'Perform one unit of work.',
        invoke: async () => ({ ok: true }),
      };
      registry.register('work.once', manifest, async () => ({ ok: true }));
    }, 1);

    await expect(runtime.on_wake(WAKE)).resolves.toEqual({
      wake_seq: 1,
      stop_reason: 'max_turns',
      turns: 1,
    });
  });

  it('returns no_progress on the second consecutive repeated-call stall', async () => {
    const repeatedCall = { id: 'repeat', name: 'work.repeat', args: { target: 'same' } };
    const provider = new MockProvider([
      { tool_calls: [repeatedCall] },
      { tool_calls: [repeatedCall] },
      { tool_calls: [repeatedCall] },
    ]);
    const { runtime } = wire(provider, (registry) => {
      const manifest: CommandManifest = {
        name: 'repeat',
        description: 'Repeat the same work.',
        invoke: async () => ({ ok: true }),
      };
      registry.register('work.repeat', manifest, async () => ({ ok: true }));
    });

    await expect(runtime.on_wake(WAKE)).resolves.toEqual({
      wake_seq: 1,
      stop_reason: 'no_progress',
      turns: 3,
    });
  });

  it('returns yielded when a silent terminal command ends the wake', async () => {
    const provider = new MockProvider([
      { tool_calls: [{ id: 'yield', name: 'done.yield', args: {} }] },
    ]);
    const { runtime } = wire(provider, (registry) => {
      const manifest: CommandManifest = {
        name: 'yield',
        description: 'Yield without an outward reply.',
        invoke: async () => ({ ok: true }),
      };
      registry.register('done.yield', manifest, async () => ({
        ok: true,
        end_turn: true,
        end_turn_kind: 'yield',
      }));
    });

    await expect(runtime.on_wake(WAKE)).resolves.toEqual({
      wake_seq: 1,
      stop_reason: 'yielded',
      turns: 1,
    });
  });

  it('returns approval_required and skips calls after a pending command', async () => {
    let laterCalls = 0;
    const provider = new MockProvider([
      {
        tool_calls: [
          { id: 'pending', name: 'danger.run', args: {} },
          { id: 'later', name: 'work.later', args: {} },
        ],
      },
    ]);
    const { runtime } = wire(provider, (registry) => {
      const dangerous: CommandManifest = {
        name: 'run',
        description: 'Require approval.',
        capabilities: [{ name: 'op:dangerous' }],
        invoke: async () => ({ ok: true }),
      };
      registry.register('danger.run', dangerous, async () => ({ ok: true }));
      const later: CommandManifest = {
        name: 'later',
        description: 'Must not run after approval parks the turn.',
        invoke: async () => ({ ok: true }),
      };
      registry.register('work.later', later, async () => {
        laterCalls += 1;
        return { ok: true };
      });
    });

    await expect(runtime.on_wake(WAKE)).resolves.toEqual({
      wake_seq: 1,
      stop_reason: 'approval_required',
      turns: 1,
    });
    expect(laterCalls).toBe(0);
    expect(runtime.state.kind).toBe('paused_for_approval');
  });

  it('returns provider_failed when sending the turn fails', async () => {
    const provider = new MockProvider([]);
    const { runtime } = wire(provider, () => undefined);

    await expect(runtime.on_wake(WAKE)).resolves.toEqual({
      wake_seq: 1,
      stop_reason: 'provider_failed',
      turns: 1,
    });
    expect(runtime.state.kind).toBe('idle');
  });

  it('returns internal_error when a turn fails outside provider send', async () => {
    const tree = makeEmptyTree();
    const registry = new TestCommandRegistry();
    const policy = new PolicyEngine({ capability_resolver: registry.capabilityResolver() });
    const operations = new TestOperations(tree, policy, registry);
    const builders = new TestBuilderRegistry();
    const runtime = new AgentRuntime({
      operations,
      renderer: {
        render: async () => {
          throw new Error('render failed');
        },
      },
      provider: new MockProvider([]),
      registry: builders,
    });

    await expect(runtime.on_wake(WAKE)).resolves.toEqual({
      wake_seq: 1,
      stop_reason: 'internal_error',
      turns: 1,
    });
    expect(runtime.state.kind).toBe('idle');
  });

  it('clears commands-only feedback immediately after the corrective render', async () => {
    const provider = new MockProvider([
      { text: 'plain text is not a command' },
      { tool_calls: [{ id: 'reply', name: 'done.reply', args: {} }] },
    ]);
    const { runtime, operations, builders, renderer } = wire(provider, (registry) => {
      const manifest: CommandManifest = {
        name: 'reply',
        description: 'Finish after correcting the invalid response.',
        invoke: async () => ({ ok: true }),
      };
      registry.register('done.reply', manifest, async () => ({ ok: true, end_turn: true }));
    });
    await seedRuntimeBlocks(runtime, operations, builders);

    await runtime.on_wake(WAKE);

    expect(renderedText(provider.last_prompt?.segments ?? [])).toContain(
      COMMANDS_ONLY_FEEDBACK_TEXT,
    );
    const afterCorrection = await renderer.render(operations.snapshot());
    expect(renderedText(afterCorrection.segments)).not.toContain(COMMANDS_ONLY_FEEDBACK_TEXT);
  });

  it('preserves commands-only feedback when the corrective render fails', async () => {
    const provider = new MockProvider([
      { text: 'plain text is not a command' },
      { tool_calls: [{ id: 'reply', name: 'done.reply', args: {} }] },
    ]);
    const tree = makeEmptyTree();
    const registry = new TestCommandRegistry();
    registry.register(
      'done.reply',
      {
        name: 'reply',
        description: 'Finish after seeing corrective feedback.',
        invoke: async () => ({ ok: true }),
      },
      async () => ({ ok: true, end_turn: true }),
    );
    const policy = new PolicyEngine({ capability_resolver: registry.capabilityResolver() });
    const operations = new TestOperations(tree, policy, registry);
    const builders = new TestBuilderRegistry();
    const baseRenderer = new TestRenderer(builders);
    let renderCount = 0;
    const renderer = {
      render: async (snapshot: Parameters<TestRenderer['render']>[0]) => {
        renderCount += 1;
        if (renderCount === 2) throw new Error('corrective render failed');
        return baseRenderer.render(snapshot);
      },
    };
    const runtime = new AgentRuntime({ operations, renderer, provider, registry: builders });
    await seedRuntimeBlocks(runtime, operations, builders);

    await expect(runtime.on_wake(WAKE)).resolves.toEqual({
      wake_seq: 1,
      stop_reason: 'internal_error',
      turns: 2,
    });
    await expect(runtime.on_wake(WAKE)).resolves.toEqual({
      wake_seq: 2,
      stop_reason: 'completed',
      turns: 1,
    });

    expect(renderedText(provider.last_prompt?.segments ?? [])).toContain(
      COMMANDS_ONLY_FEEDBACK_TEXT,
    );
  });
});
