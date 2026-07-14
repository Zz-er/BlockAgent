/**
 * test/contract_wiring.test.ts — launch() wiring for the contract-model apps
 * (impl-cli, exec-wave4).
 *
 * Asserts the R-6 boot wiring lands correctly without driving a real model:
 *   1. With task + stats + messages enabled, launch installs all of them and boot
 *      does NOT crash (the registerContract → install → runtime(registry) → seed
 *      order is intact; an unsatisfiable bind or a mis-seeded bookkeeping block would
 *      throw or fail to install here).
 *   2. The agent tool catalog EXCLUDES the contract-model plumbing commands: the
 *      readonly `via` count commands (task.count / messages.count), the read-only
 *      query commands (task.list / task.get), and the externally-fed task.ingest
 *      (allowed_invokers excludes the agent on all of these) — while the agent's own
 *      write commands (task.add / task.complete) ARE advertised.
 *   3. stats is DISABLED by default (DEFAULTS.apps.stats.enabled === false), so a
 *      default-config boot installs no `stats` app.
 *
 * Storage is redirected to a temp dir so the suite never writes the repo's
 * .block-agent. Mirrors launch.test.ts (drive one mock turn to capture the catalog).
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { MockProvider } from '@block-agent/core/provider/mock.js';

import { launch, organizationAdmissionRuntime } from '../src/launch.js';
import { makeCliChannel } from '../src/cli_channel.js';
import { makeExternalTaskAdapter } from '../src/external_task_adapter.js';
import { loadConfig, DEFAULTS } from '../src/config.js';
import type { LauncherConfig } from '../src/types.js';

/** A mock-provider config with task + stats + messages all enabled, storage in `dir`. */
function fourAppConfig(dir: string): LauncherConfig {
  return {
    provider: { kind: 'mock', model: 'mock' },
    apps: {
      agent_identity: { enabled: true },
      messages: { enabled: true },
      memory: { enabled: false },
      base: { enabled: false },
      memory_letta: { enabled: false },
      task: { enabled: true },
      stats: { enabled: true },
      im_proxy: { enabled: false },
      oa_proxy: { enabled: false },
      task_proxy: { enabled: false },
      skill: { enabled: false },
    },
    storage_dir: dir,
  };
}

describe('contract-model launch wiring', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'block-agent-contract-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('installs task + stats + messages without crashing the boot', async () => {
    const agent = await launch(fourAppConfig(dir));

    // All three contract-model apps are registered (registerContract → install order
    // held; an unresolvable provides/consumes bind would have failed installation).
    expect(agent.registry.get('messages')).not.toBeNull();
    expect(agent.registry.get('task')).not.toBeNull();
    expect(agent.registry.get('stats')).not.toBeNull();

    // The seed pass (under runtime.root) attached the projection blocks: a render
    // produces a non-empty prompt (the runtime bookkeeping blocks + app blocks).
    const prompt = await agent.renderer.render(agent.operations.snapshot());
    expect(prompt.segments.length).toBeGreaterThan(0);
  });

  it('excludes count/query/ingest commands from the agent tool catalog, keeps writes', async () => {
    const agent = await launch(fourAppConfig(dir));

    // Drive one real turn so the provider is sent the catalog (mock replies once).
    await makeCliChannel(agent).submit('hello');

    const provider = agent.provider as MockProvider;
    const names = (provider.last_opts?.tools ?? []).map((t) => t.name);

    // The contract `via` count commands are readonly + app/user-only → never advertised.
    expect(names).not.toContain('task.count');
    expect(names).not.toContain('messages.count');
    // Read-only query commands (agent already sees the projection block) → excluded.
    expect(names).not.toContain('task.list');
    expect(names).not.toContain('task.get');
    // External-only ingestion (agent must not forge a task) → excluded.
    expect(names).not.toContain('task.ingest');
    // Physical purge is operator-only → excluded.
    expect(names).not.toContain('task.remove_physical');
    // User-only config command → excluded.
    expect(names).not.toContain('task.set_config');
    expect(names).not.toContain('stats.set_config');

    // …but the agent's own write commands ARE advertised (it can act on tasks).
    expect(names).toContain('task.add');
    expect(names).toContain('task.complete');
    expect(names).toContain('task.reopen');
    expect(names).toContain('task.remove');
  });

  it('stats is disabled by default — a default-config boot installs no stats app', async () => {
    // DEFAULTS pins stats off (§4.4): assert the source of truth first…
    expect(DEFAULTS.apps.stats.enabled).toBe(false);

    // …then a boot from the resolved default config (mock provider, no flags) must not
    // install stats, while task (default on) is present.
    const cfg = loadConfig(['--dry-run'], { BLOCK_AGENT_STORAGE_DIR: dir });
    const agent = await launch(cfg);
    expect(agent.registry.get('stats')).toBeNull();
    expect(agent.registry.get('task')).not.toBeNull();
    await agent.shutdown?.();
  });
  it('registers the Organization Node keyed task authority only when the assistant is configured', async () => {
    const previousUrl = process.env['ORGANIZATION_NODE_URL'];
    const previousSession = process.env['ORGANIZATION_NODE_SESSION'];
    const previousEvidenceKey = process.env['ORGANIZATION_NODE_EVIDENCE_KEY'];
    process.env['ORGANIZATION_NODE_URL'] = 'http://127.0.0.1:1';
    process.env['ORGANIZATION_NODE_SESSION'] = 'test-session';
    process.env['ORGANIZATION_NODE_EVIDENCE_KEY'] = Buffer.alloc(32, 1).toString('base64');
    try {
      const config = fourAppConfig(dir);
      config.apps.organization_assistant = { enabled: true };
      const agent = await launch(config);
      expect(agent.registry.get('organization_assistant')).not.toBeNull();
      expect(agent.registry.resolve_managed('organization_assistant.task_mutate')).toEqual({
        effect: 'external', idempotency: 'keyed', reconciliation: 'status_lookup',
      });
      await organizationAdmissionRuntime(agent.runtime)?.journal.close();
    } finally {
      if (previousUrl === undefined) delete process.env['ORGANIZATION_NODE_URL']; else process.env['ORGANIZATION_NODE_URL'] = previousUrl;
      if (previousSession === undefined) delete process.env['ORGANIZATION_NODE_SESSION']; else process.env['ORGANIZATION_NODE_SESSION'] = previousSession;
      if (previousEvidenceKey === undefined) delete process.env['ORGANIZATION_NODE_EVIDENCE_KEY']; else process.env['ORGANIZATION_NODE_EVIDENCE_KEY'] = previousEvidenceKey;
    }
  });

  it('wires IM, Organization Node task events, and scans through one production admission composition', async () => {
    const previousOrganization = process.env['ORGANIZATION_NODE_ORGANIZATION_ID'];
    process.env['ORGANIZATION_NODE_ORGANIZATION_ID'] = 'org-cli-a';
    try {
      const config = fourAppConfig(dir);
      config.apps.im_proxy.enabled = true;
      config.apps.organization_assistant = { enabled: true };
      const agent = await launch(config);
      expect(organizationAdmissionRuntime(agent.runtime)).toBeDefined();
      await expect(agent.operations.invoke_command('im_proxy.admit_objective_trigger', {
        delivery_dedupe_key: 'im-cli-1', object_ref: 'opaque-task-cli', source_revision: 1,
      }, { invoker: 'app' })).resolves.toMatchObject({ ok: true });
      const taskEvent = await agent.operations.invoke_command('organization_assistant.admit_task_event', {
        delivery_dedupe_key: 'event-cli-2', object_ref: 'opaque-task-cli', source_revision: 2,
      }, { invoker: 'app' });
      expect(taskEvent).toEqual({ ok: true, data: { admitted: true } });
      await expect(agent.operations.invoke_command('organization_assistant.admit_scheduled_scan', {
        delivery_dedupe_key: 'scan-cli-3', object_ref: 'opaque-task-cli', source_revision: 3, terminal_operation: 'cancel',
      }, { invoker: 'app' })).resolves.toMatchObject({ ok: true });
      const journal = organizationAdmissionRuntime(agent.runtime)!.journal;
      expect(Object.keys(journal.state.objectives)).toHaveLength(1);
      expect(Object.keys(journal.state.triggers)).toHaveLength(3);
      expect(journal.state.objectives[Object.keys(journal.state.objectives)[0]!]!).toMatchObject({
        state: 'accepted', admitted_source_revision: 3,
        completion: { requirements: [expect.objectContaining({ expected_state: 'complete', minimum_source_revision: 2 })] },
      });
      expect(journal.state.triggers[Object.keys(journal.state.triggers).find((id) => journal.state.triggers[id]!.source_revision === 3)!]!.termination_intent).toBe('cancel');
      await journal.close();
    } finally {
      if (previousOrganization === undefined) delete process.env['ORGANIZATION_NODE_ORGANIZATION_ID']; else process.env['ORGANIZATION_NODE_ORGANIZATION_ID'] = previousOrganization;
    }
  });

  it('recovers admission IDs across a CLI restart without duplicating canonical Objectives', async () => {
    const previousOrganization = process.env['ORGANIZATION_NODE_ORGANIZATION_ID'];
    process.env['ORGANIZATION_NODE_ORGANIZATION_ID'] = 'org-cli-restart';
    try {
      const config = fourAppConfig(dir);
      config.apps.im_proxy.enabled = true;
      config.apps.organization_assistant = { enabled: true };
      const first = await launch(config);
      await expect(first.operations.invoke_command('im_proxy.admit_objective_trigger', {
        delivery_dedupe_key: 'restart-im-1', object_ref: 'opaque-task-existing', source_revision: 1,
      }, { invoker: 'app' })).resolves.toMatchObject({ ok: true });
      await expect(first.operations.invoke_command('organization_assistant.admit_task_event', {
        delivery_dedupe_key: 'restart-event-before-close', object_ref: 'opaque-task-existing', source_revision: 2,
      }, { invoker: 'app' })).resolves.toMatchObject({ ok: true });
      await organizationAdmissionRuntime(first.runtime)!.journal.close();

      const reopened = await launch(config);
      await expect(reopened.operations.invoke_command('organization_assistant.admit_task_event', {
        delivery_dedupe_key: 'restart-event-existing', object_ref: 'opaque-task-existing', source_revision: 3,
      }, { invoker: 'app' })).resolves.toMatchObject({ ok: true });
      await expect(reopened.operations.invoke_command('organization_assistant.admit_scheduled_scan', {
        delivery_dedupe_key: 'restart-scan-new', object_ref: 'opaque-task-new', source_revision: 1,
      }, { invoker: 'app' })).resolves.toMatchObject({ ok: true });
      const journal = organizationAdmissionRuntime(reopened.runtime)!.journal;
      expect(Object.keys(journal.state.objectives)).toHaveLength(2);
      expect(new Set(journal.events.map((event) => event.event_id)).size).toBe(journal.events.length);
      await journal.close();
    } finally {
      if (previousOrganization === undefined) delete process.env['ORGANIZATION_NODE_ORGANIZATION_ID']; else process.env['ORGANIZATION_NODE_ORGANIZATION_ID'] = previousOrganization;
    }
  });

  it('does not persist raw delivery targets, credentials, or paths from Organization ingress', async () => {
    const config = fourAppConfig(dir);
    config.apps.im_proxy.enabled = true;
    const agent = await launch(config);
    await expect(agent.operations.invoke_command('im_proxy.admit_objective_trigger', {
      delivery_dedupe_key: 'unsafe-delivery', object_ref: 'opaque-task-delivery', source_revision: 1,
      delivery_binding_ref: 'https://token:secret@authority.internal/task/42',
    }, { invoker: 'app' })).resolves.toMatchObject({ ok: false });
    const journal = organizationAdmissionRuntime(agent.runtime)!.journal;
    expect(JSON.stringify(journal.events)).not.toContain('authority.internal');
    expect(JSON.stringify(journal.events)).not.toContain('secret');
    expect(JSON.stringify(journal.events)).not.toContain('/task/42');
    await journal.close();
  });
});

describe('ExternalTaskAdapter', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'block-agent-ext-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('authenticates as invoker=app with an ext:<source> identity', async () => {
    const agent = await launch(fourAppConfig(dir));
    const adapter = makeExternalTaskAdapter(agent.operations, 'webhook');
    const ctx = adapter.authenticate();
    expect(ctx.invoker).toBe('app');
    expect(ctx.identity).toBe('ext:webhook');
    expect(adapter.id).toBe('external_task');
    expect(adapter.source).toBe('webhook');
  });

  it('ingests an external task through the chokepoint (invoker=app passes the gate)', async () => {
    const agent = await launch(fourAppConfig(dir));
    const adapter = makeExternalTaskAdapter(agent.operations, 'github');

    // task.ingest is allowed_invokers ['app','user']; the adapter's invoker=app passes.
    const res = (await adapter.ingest({ title: 'review PR #7', ext_id: 'gh-7' })) as {
      ok: boolean;
    };
    expect(res.ok).toBe(true);

    // The task is now durably present: task.count (invoker=app, readonly query) reports 1.
    const count = (await agent.operations.invoke_command('task.count', {}, { invoker: 'app' })) as {
      ok: boolean;
      data?: unknown;
    };
    expect(count.ok).toBe(true);
    expect(count.data).toBe(1);
  });
});
