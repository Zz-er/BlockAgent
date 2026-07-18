import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { launch } from '../src/launch.js';
import type { LaunchedAgent, LauncherConfig } from '../src/types.js';

const originalEnvironment = { ...process.env };
const servers: Server[] = [];
const agents: LaunchedAgent[] = [];
const roots: string[] = [];

async function launchFailure(launcherConfig: LauncherConfig): Promise<unknown> {
  try {
    const agent = await launch(launcherConfig);
    agents.push(agent);
    return null;
  } catch (error) {
    return error;
  }
}

function config(storage_dir: string, kernel = true): LauncherConfig {
  return {
    provider: { kind: 'mock', model: 'mock' },
    apps: {
      agent_identity: { enabled: false }, messages: { enabled: false }, memory: { enabled: false },
      base: { enabled: false }, memory_letta: { enabled: false }, task: { enabled: false },
      stats: { enabled: false }, im_proxy: { enabled: false }, oa_proxy: { enabled: false },
      task_proxy: { enabled: false }, skill: { enabled: false }, organization_assistant: { enabled: true },
    },
    storage_dir,
    ...(kernel ? { execution_kernel: { enabled: true, instance_id: 'authority-test', organization_id: 'org-a' } } : {}),
  };
}

function authorityEnvironment(url: string, session = 'test-session'): void {
  process.env['ORGANIZATION_NODE_URL'] = url;
  process.env['ORGANIZATION_NODE_SESSION'] = session;
  process.env['ORGANIZATION_NODE_EVIDENCE_KEY'] = Buffer.alloc(32, 1).toString('base64');
  process.env['ORGANIZATION_NODE_ORGANIZATION_ID'] = 'org-a';
  process.env['ORGANIZATION_NODE_STARTUP_TIMEOUT_MS'] = '50';
}

async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function root(): Promise<string> {
  const value = await mkdtemp(join(tmpdir(), 'block-agent-authority-launch-'));
  roots.push(value);
  return value;
}

afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.shutdown?.()));
  servers.reverse().forEach((server) => server.closeAllConnections());
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) =>
    server.close((error) => error === undefined ? resolve() : reject(error)))));
  await Promise.all(roots.splice(0).map((value) => rm(value, { recursive: true, force: true })));
  for (const key of Object.keys(process.env)) if (!(key in originalEnvironment)) delete process.env[key];
  Object.assign(process.env, originalEnvironment);
});

describe('production Organization authority launch gate', () => {
  it('preserves disabled authority only when all settings and the task-mode Kernel requirement are absent', async () => {
    const agent = await launch(config(await root(), false));
    agents.push(agent);
    expect(agent.registry.get('organization_assistant')).not.toBeNull();
    expect(agent.registry.resolve_managed('organization_assistant.task_mutate')).toBeNull();
  });

  it('rejects a task-mode Kernel launch when authority settings are all absent', async () => {
    await expect(launch(config(await root()))).rejects.toThrow(/Organization Node.*required/i);
  });

  it.each([
    ['URL only', { ORGANIZATION_NODE_URL: 'http://127.0.0.1:1' }],
    ['session only', { ORGANIZATION_NODE_SESSION: 'test-session' }],
    ['evidence key only', { ORGANIZATION_NODE_EVIDENCE_KEY: Buffer.alloc(32, 1).toString('base64') }],
    ['startup timeout only', { ORGANIZATION_NODE_STARTUP_TIMEOUT_MS: '50' }],
  ])('rejects partial authority configuration: %s', async (_name, values) => {
    Object.assign(process.env, values);
    const error = await launchFailure(config(await root(), false));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Organization Node.*configuration/i);
  });

  it.each([
    ['malformed URL', 'not-a-url', 'test-session'],
    ['invalid session', 'http://127.0.0.1:1', '   '],
  ])('rejects %s before registry installation', async (_name, url, session) => {
    authorityEnvironment(url, session);
    await expect(launch(config(await root()))).rejects.toThrow(/Organization Node/i);
  });

  it('rejects invalid credentials during the startup refresh', async () => {
    const url = await listen((_request, response) => {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'invalid session' }));
    });
    authorityEnvironment(url, 'invalid-session');
    await expect(launch(config(await root()))).rejects.toThrow(/Organization Node.*401/i);
  });

  it.each([
    ['missing assignment', { assignment: null }],
    ['malformed nested entry', {
      assignment: { id: 'assignment-a', principal_id: 'agent-a', version: 1 },
      policy: { allowed_capabilities: [], approval_required_capabilities: [], max_actions_per_hour: 1, version: 1 },
      attention_items: [null], action_requests: [], briefings: [],
    }],
  ])('rejects a malformed startup refresh response: %s', async (_name, payload) => {
    const url = await listen((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    });
    authorityEnvironment(url);
    const error = await launchFailure(config(await root()));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Organization Node.*malformed/i);
  });

  it('rejects an unreachable authority within the configured startup timeout', async () => {
    authorityEnvironment('http://127.0.0.1:1');
    const started = Date.now();
    await expect(launch(config(await root()))).rejects.toThrow(/Organization Node/i);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('aborts a hung authority refresh within the configured startup timeout', async () => {
    const url = await listen(() => undefined);
    authorityEnvironment(url);
    const started = Date.now();
    await expect(launch(config(await root()))).rejects.toThrow(/Organization Node.*timed out/i);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('registers task_mutate only after a valid authenticated startup refresh', async () => {
    const url = await listen((request, response) => {
      expect(request.headers.authorization).toBe('Bearer test-session');
      expect(request.url).toBe('/api/org/v1/agent-svc/organization/context');
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        assignment: { id: 'assignment-a', principal_id: 'agent-a', version: 1 },
        policy: { allowed_capabilities: [], approval_required_capabilities: [], max_actions_per_hour: 1, version: 1 },
        attention_items: [], action_requests: [], briefings: [],
      }));
    });
    authorityEnvironment(url);
    const agent = await launch(config(await root()));
    agents.push(agent);
    expect(agent.registry.resolve_managed('organization_assistant.task_mutate')).toEqual({
      effect: 'external', idempotency: 'keyed', reconciliation: 'status_lookup',
    });
  }, 30_000);
});
