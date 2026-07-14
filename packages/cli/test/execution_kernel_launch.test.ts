import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { awaitTurnsSettled, executionKernelRuntime, launch, organizationAdmissionRuntime } from '../src/launch.js';
import type { LauncherConfig } from '../src/types.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

function config(storage_dir: string, execution_kernel?: LauncherConfig['execution_kernel']): LauncherConfig {
  return {
    provider: { kind: 'mock', model: 'mock' }, storage_dir, ...(execution_kernel === undefined ? {} : { execution_kernel }),
    apps: {
      agent_identity: { enabled: false }, messages: { enabled: false }, memory: { enabled: false }, base: { enabled: false },
      memory_letta: { enabled: false }, task: { enabled: false }, stats: { enabled: false }, skill: { enabled: false },
      im_proxy: { enabled: false }, oa_proxy: { enabled: false }, task_proxy: { enabled: false },
    },
  };
}

describe('execution kernel launch composition', () => {
  it('leaves the legacy default unchanged and creates one durable query runtime only when opted in', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-launch-'));
    roots.push(root);
    const legacy = await launch(config(root));
    expect(executionKernelRuntime(legacy.runtime)).toBeUndefined();

    const enabled = await launch(config(root, { enabled: true, instance_id: 'agent-a', organization_id: 'org-a' }));
    const query = executionKernelRuntime(enabled.runtime)!;
    expect(query.instance_id).toBe('agent-a');
    expect(query.organization_id).toBe('org-a');
    expect((await query.snapshot()).cursor).toBe(0);
    await organizationAdmissionRuntime(enabled.runtime)!.journal.close();

    const restarted = await launch(config(root, { enabled: true, instance_id: 'agent-a', organization_id: 'org-a' }));
    expect((await executionKernelRuntime(restarted.runtime)!.snapshot()).cursor).toBe(0);
    await organizationAdmissionRuntime(restarted.runtime)!.journal.close();
  });

  it('drives a production opt-in admission into durable objective, run, turn, and context records', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-live-'));
    roots.push(root);
    const enabled = await launch(config(root, { enabled: true, instance_id: 'agent-live', organization_id: 'org-live' }));
    const composition = organizationAdmissionRuntime(enabled.runtime)!;

    await composition.admission.task_event({
      delivery_dedupe_key: 'live-admission-1', object_ref: 'opaque-live-task', source_revision: 1,
    });
    await awaitTurnsSettled(enabled.runtime);

    const snapshot = await executionKernelRuntime(enabled.runtime)!.snapshot();
    expect(snapshot.objectives).toHaveLength(1);
    expect(snapshot.runs).toHaveLength(1);
    expect(snapshot.turns).toHaveLength(1);
    expect(snapshot.contexts).toHaveLength(1);
    await composition.journal.close();
  });

  it('isolates runtime directories by safe instance id and rejects organization mismatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-isolation-'));
    roots.push(root);
    const first = await launch(config(root, { enabled: true, instance_id: 'agent-one', organization_id: 'org-one' }));
    const second = await launch(config(root, { enabled: true, instance_id: 'agent-two', organization_id: 'org-two' }));
    await organizationAdmissionRuntime(first.runtime)!.admission.task_event({ delivery_dedupe_key: 'first-only', object_ref: 'opaque-first', source_revision: 1 });
    await awaitTurnsSettled(first.runtime);
    expect((await executionKernelRuntime(first.runtime)!.snapshot()).objectives).toHaveLength(1);
    expect((await executionKernelRuntime(second.runtime)!.snapshot()).objectives).toHaveLength(0);
    await organizationAdmissionRuntime(first.runtime)!.journal.close();
    await organizationAdmissionRuntime(second.runtime)!.journal.close();

    await expect(launch(config(root, { enabled: true, instance_id: '../unsafe', organization_id: 'org-one' }))).rejects.toThrow('execution_kernel configuration is invalid');
  });

  it('fails closed for reply admission when the composition has no authenticated opaque delivery binding', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-delivery-denied-'));
    roots.push(root);
    const enabled = await launch(config(root, { enabled: true, instance_id: 'agent-delivery', organization_id: 'org-delivery' }));
    expect(() => organizationAdmissionRuntime(enabled.runtime)!.admission.im_trigger({
      delivery_dedupe_key: 'reply-1', object_ref: 'opaque-conversation', source_revision: 1,
      delivery_binding_ref: 'org-delivery:missing-binding',
    })).toThrow('composition-issued handle');
    await organizationAdmissionRuntime(enabled.runtime)!.journal.close();
  });

  it('fails launch closed for partial IM delivery configuration', async () => {
    const root = mkdtempSync(join(tmpdir(), 'block-agent-execution-delivery-config-'));
    roots.push(root);
    const previous = process.env['BLOCK_AGENT_IM_DELIVERY_URL'];
    process.env['BLOCK_AGENT_IM_DELIVERY_URL'] = 'http://127.0.0.1:1';
    try {
      await expect(launch(config(root, { enabled: true, instance_id: 'agent-config', organization_id: 'org-config' })))
        .rejects.toThrow('IM delivery runtime configuration is incomplete');
    } finally {
      if (previous === undefined) delete process.env['BLOCK_AGENT_IM_DELIVERY_URL'];
      else process.env['BLOCK_AGENT_IM_DELIVERY_URL'] = previous;
    }
  });
});
