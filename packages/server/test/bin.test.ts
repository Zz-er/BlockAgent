/**
 * server/test/bin.test.ts — the headless serve entry's config resolution (D6 §8 seam 2 / §3.1).
 *
 * `resolveServeConfig` turns `--config <path> --name <id> [--port] [--host]` into the
 * LauncherConfig + the instance's endpoint, reusing `loadConfig`'s precedence chain. These
 * tests assert the §3.1 instance keying (name required; per-instance data dir) and that the
 * API key never enters the resolved config (it stays env-only — loadConfig never reads a key).
 * Pure: no socket bind here (the live serve()+/health path is covered by health.test.ts).
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { launchServeInstance, resolveServeConfig } from '@block-agent/server/bin.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))));

describe('resolveServeConfig — headless serve instance keying', () => {
  it('requires --name (it keys the data dir + endpoint)', () => {
    expect(() => resolveServeConfig(['--provider', 'mock'], {})).toThrow(/--name/);
  });

  it('derives a per-instance storage_dir nested under the resolved base', () => {
    const { config, name } = resolveServeConfig(
      ['--name', 'agent-7', '--provider', 'mock', '--storage-dir', '/data'],
      {},
    );
    expect(name).toBe('agent-7');
    // Each instance gets its OWN data dir so two co-located instances never collide.
    expect(config.storage_dir).toBe(join('/data', 'agent-7'));
  });

  it('keys port/host from flags (port-per-instance), defaulting host to loopback', () => {
    const { port, host } = resolveServeConfig(['--name', 'a', '--port', '9100'], {});
    expect(port).toBe(9100);
    expect(host).toBe('127.0.0.1');
  });

  it('falls back to the default port when --port is absent', () => {
    const { port } = resolveServeConfig(['--name', 'a'], {});
    expect(port).toBe(7345);
  });

  it('honors the loadConfig precedence chain (flags resolve the provider)', () => {
    const { config } = resolveServeConfig(['--name', 'a', '--provider', 'mock'], {});
    expect(config.provider.kind).toBe('mock');
    expect(config.execution_kernel).toEqual({
      enabled: true,
      instance_id: 'a',
      organization_id: 'organization-default',
    });
  });

  it('preserves the explicit one-release legacy rollback', () => {
    const { config } = resolveServeConfig([
      '--name', 'legacy-a', '--provider', 'mock', '--execution-kernel=false',
    ], {});
    expect(config.execution_kernel).toBeUndefined();
    expect(config.execution_legacy_rollback).toBe(true);
  });

  it('does not rewrite an explicitly selected instance named default', () => {
    const { config } = resolveServeConfig([
      '--name', 'server-name', '--provider', 'mock', '--execution-instance-id', 'default',
    ], {});
    expect(config.execution_kernel?.instance_id).toBe('default');
  });

  it('never carries an API key in the resolved config (key stays env-only)', () => {
    const env = { ANTHROPIC_API_KEY: 'sk-should-not-leak', OPENAI_API_KEY: 'sk-also-not' };
    const { config } = resolveServeConfig(['--name', 'a', '--provider', 'mock'], env);
    // No key field anywhere in the config (loadConfig never reads/echoes a key).
    const serialized = JSON.stringify(config);
    expect(serialized).not.toContain('sk-should-not-leak');
    expect(serialized).not.toContain('sk-also-not');
  });

  it.each([
    ['missing authority credential', {}],
    ['invalid domain mutator URL', {
      ORGANIZATION_NODE_EVIDENCE_KEY: Buffer.alloc(32, 1).toString('base64'), ORGANIZATION_NODE_TASK_AUTH_TOKEN: 'route-token', ORGANIZATION_NODE_TASK_MUTATOR_TOKEN: 'mutator-token',
      ORGANIZATION_NODE_TASK_ORGANIZATION_ID: 'org-a', ORGANIZATION_NODE_TASK_SCOPE: 'kernel', ORGANIZATION_NODE_TASK_MUTATOR_URL: 'not-a-url', ORGANIZATION_NODE_TASK_RECONCILER_URL: 'http://127.0.0.1/reconcile',
    }],
  ])('fails closed when enabled Organization authority has %s', async (_name, values) => {
    const dir = await mkdtemp(join(tmpdir(), 'blockagent-bin-authority-')); roots.push(dir);
    await expect(launchServeInstance(['--name', 'authority', '--provider', 'mock', '--storage-dir', dir, '--port', '0'], {
      ORGANIZATION_NODE_TASK_AUTHORITY_ENABLED: '1', ...values,
    })).rejects.toThrow(/Organization Node/);
  });

  it('rejects partial Organization authority settings when the enabled flag is absent', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'blockagent-bin-authority-partial-')); roots.push(dir);
    await expect(launchServeInstance(['--name', 'authority', '--provider', 'mock', '--storage-dir', dir, '--port', '0'], {
      ORGANIZATION_NODE_TASK_SCOPE: 'kernel',
    })).rejects.toThrow(/Organization Node.*configuration/i);
  });

  it('rejects an invalid Organization authority scope before binding the server', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'blockagent-bin-authority-scope-')); roots.push(dir);
    await expect(launchServeInstance(['--name', 'authority', '--provider', 'mock', '--storage-dir', dir, '--port', '0'], {
      ORGANIZATION_NODE_TASK_AUTHORITY_ENABLED: '1', ORGANIZATION_NODE_EVIDENCE_KEY: Buffer.alloc(32, 1).toString('base64'),
      ORGANIZATION_NODE_TASK_AUTH_TOKEN: 'route-token', ORGANIZATION_NODE_TASK_MUTATOR_TOKEN: 'mutator-token',
      ORGANIZATION_NODE_TASK_ORGANIZATION_ID: 'org-a', ORGANIZATION_NODE_TASK_SCOPE: 'invalid scope',
      ORGANIZATION_NODE_TASK_MUTATOR_URL: 'http://127.0.0.1/mutate', ORGANIZATION_NODE_TASK_RECONCILER_URL: 'http://127.0.0.1/reconcile',
    })).rejects.toThrow(/Organization Node.*scope/i);
  });

  it('fails closed when enabled Organization authority storage is not writable as a directory', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'blockagent-bin-authority-file-')), 'not-a-directory'); roots.push(join(file, '..'));
    await writeFile(file, 'not a storage directory');
    await expect(launchServeInstance(['--name', 'authority', '--provider', 'mock', '--storage-dir', file, '--port', '0'], {
      ORGANIZATION_NODE_TASK_AUTHORITY_ENABLED: '1', ORGANIZATION_NODE_EVIDENCE_KEY: Buffer.alloc(32, 1).toString('base64'),
      ORGANIZATION_NODE_TASK_AUTH_TOKEN: 'route-token', ORGANIZATION_NODE_TASK_MUTATOR_TOKEN: 'mutator-token', ORGANIZATION_NODE_TASK_ORGANIZATION_ID: 'org-a', ORGANIZATION_NODE_TASK_SCOPE: 'kernel',
      ORGANIZATION_NODE_TASK_MUTATOR_URL: 'http://127.0.0.1/mutate', ORGANIZATION_NODE_TASK_RECONCILER_URL: 'http://127.0.0.1/reconcile',
    })).rejects.toThrow();
  });
});
