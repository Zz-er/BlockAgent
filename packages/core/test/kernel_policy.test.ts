import { describe, expect, it } from 'vitest';

import { PolicyEngine, CAP } from '../src/core/policy.js';
import type { InvokerContext } from '../src/core/types.js';

const KERNEL = { invoker: 'kernel', identity: 'execution-kernel' } as InvokerContext;

function decision(options: {
  readonly allowed?: readonly InvokerContext['invoker'][];
  readonly capabilities?: readonly string[];
  readonly full_name?: string;
}) {
  const policy = new PolicyEngine({
    capability_resolver: () => (options.capabilities ?? []).map((name) => ({ name })),
    allowed_invokers_resolver: () => options.allowed ?? null,
  });
  return policy.check({ full_name: options.full_name ?? 'im_proxy.reply_current_trigger', args: { body: 'hello' } }, KERNEL);
}

describe('fail-closed Kernel policy lane', () => {
  it('allows only an explicitly Kernel-bound current-trigger reply', () => {
    expect(decision({
      allowed: ['kernel'], capabilities: [CAP.reply_current_trigger],
    })).toEqual({ kind: 'allow' });
  });

  it('allows a different explicitly Kernel-bound managed capability without weakening delivery', () => {
    expect(decision({
      full_name: 'organization_assistant.task_mutate',
      allowed: ['kernel'], capabilities: [CAP.net_http],
    })).toEqual({ kind: 'allow' });
  });

  it.each([
    ['missing invoker declaration', { capabilities: [CAP.reply_current_trigger] }],
    ['capability-free declaration', { allowed: ['kernel'], capabilities: [] }],
    ['missing narrow capability', { allowed: ['kernel'], capabilities: [CAP.block_write] }],
    ['excess capability', {
      allowed: ['kernel'], capabilities: [CAP.reply_current_trigger, CAP.net_http],
    }],
  ])('denies %s', (_label, options) => {
    expect(decision(options as Parameters<typeof decision>[0])).toMatchObject({ kind: 'deny' });
  });

  it('does not change the existing user, agent, or app lanes', () => {
    const policy = new PolicyEngine({
      capability_resolver: () => [{ name: CAP.block_write }],
      allowed_invokers_resolver: () => null,
    });
    for (const invoker of ['user', 'agent', 'app'] as const) {
      expect(policy.check({ full_name: 'demo.put', args: {} }, { invoker })).toEqual({ kind: 'allow' });
    }
  });
});
