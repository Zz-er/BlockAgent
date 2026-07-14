import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { afterEach, describe, expect, it } from 'vitest';

import { executionKernelRuntime, launch } from '../src/launch.js';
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

    if (process.platform === 'win32') {
      await expect(launch(config(root, { enabled: true, instance_id: 'agent-a', organization_id: 'org-a' }))).rejects.toThrow(/fsync|EPERM/i);
      return;
    }
    const enabled = await launch(config(root, { enabled: true, instance_id: 'agent-a', organization_id: 'org-a' }));
    const runtime = executionKernelRuntime(enabled.runtime)!;
    const query = runtime.query!;
    expect(query.instance_id).toBe('agent-a');
    expect(query.organization_id).toBe('org-a');
    expect((await query.snapshot()).cursor).toBe(0);
    await runtime.journal.close();

    const restarted = await launch(config(root, { enabled: true, instance_id: 'agent-a', organization_id: 'org-a' }));
    const restartedRuntime = executionKernelRuntime(restarted.runtime)!;
    expect((await restartedRuntime.query!.snapshot()).cursor).toBe(0);
    await restartedRuntime.journal.close();
  });
});
