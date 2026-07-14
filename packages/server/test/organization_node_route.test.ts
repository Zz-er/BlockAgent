import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, test } from 'vitest';
import { managedRequestDigest } from '@block-agent/core/app/managed.js';
import type { ManagedExternalDispatch } from '@block-agent/core/app/types.js';
import {
  createOrganizationTaskNodeComposition,
  DurableOrganizationTaskAuthority,
} from '@block-agent/app-organization_assistant/task_authority.js';
import { launchServeInstance } from '@block-agent/server/bin.js';
import { serve } from '@block-agent/server/serve.js';
import { mockConfig } from './_support.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))));

const envelope = {
  version: 1 as const, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', call_id: 'call-1',
  attempt: 1, idempotency_key: 'key-1', deadline_at: '2099-07-14T12:00:00.000Z', fence_token: 'epoch-1',
};
const args = { operation: 'complete', task_ref: 'opaque-task-a', terminal_state: 'done' } as const;
const mutation: ManagedExternalDispatch = {
  call_id: envelope.call_id, idempotency_key: envelope.idempotency_key,
  request_sha256: managedRequestDigest('organization_assistant.task_mutate', args, envelope), args, envelope,
};

test('mounts the authenticated Organization Node route and recovers a persisted reservation after restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'blockagent-server-org-node-')); roots.push(dir);
  const key = Buffer.alloc(32, 4);
  const auth = { organization_id: 'org-a', scope: 'kernel', session_id: 'session-a' };
  const crashed = new DurableOrganizationTaskAuthority({
    dir, evidence_key: key, now: () => '2026-07-14T00:00:00.000Z',
    fault_hook: async (point) => { if (point === 'after_reservation') throw new Error('crash after reservation'); },
    mutate: async () => ({ source_revision: 7, receipt_id: 'opaque-never' }),
  });
  await expect(crashed.reserve(auth, mutation)).rejects.toThrow('crash after reservation');
  crashed.close();

  let mutations = 0;
  const authority = new DurableOrganizationTaskAuthority({
    dir, evidence_key: key, now: () => '2026-07-14T00:00:00.000Z',
    mutate: async () => ({ source_revision: 7, receipt_id: `opaque-recovered-${++mutations}` }),
  });
  const composition = createOrganizationTaskNodeComposition({
    authority, recovery_poll_ms: 5,
    authenticate: async (request) => request.headers.authorization === 'Bearer good' ? auth : undefined,
  });
  const running = await serve(mockConfig(), { port: 0, http_handler: composition.http_handler });
  try {
    const base = `http://127.0.0.1:${running.port}`;
    await expect(fetch(`${base}/api/org/v1/agent-svc/tasks/keyed-mutations/status?call_id=call-1&idempotency_key=key-1&request_sha256=${mutation.request_sha256}`, { headers: { authorization: 'Bearer bad' } }).then((response) => response.status)).resolves.toBe(401);
    await expect.poll(async () => (await fetch(`${base}/api/org/v1/agent-svc/tasks/keyed-mutations/status?call_id=call-1&idempotency_key=key-1&request_sha256=${mutation.request_sha256}`, { headers: { authorization: 'Bearer good' } })).json(), { timeout: 1_000 }).toMatchObject({ kind: 'receipt', receipt: { kind: 'succeeded', call_id: 'call-1' } });
    expect(mutations).toBe(1);
  } finally {
    await running.close();
    await composition.close();
    authority.close();
  }
});

test('entrypoint configuration owns the Organization authority route and restart recovery', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'blockagent-server-entry-org-node-')); roots.push(dir);
  const key = Buffer.alloc(32, 5).toString('base64');
  let phase: 'timeout' | 'reconcile' = 'timeout';
  let domainRequests = 0;
  const domain = await new Promise<Server>((resolve) => {
    const server = createServer((request, response) => {
      domainRequests += 1;
      if (phase === 'timeout') return;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ receipt_id: phase === 'reconcile' ? 'opaque-entry-recovered' : 'opaque-entry', source_revision: 7 }));
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
  const domainPort = (domain.address() as import('node:net').AddressInfo).port;
  const env = {
    ORGANIZATION_NODE_TASK_AUTHORITY_ENABLED: '1', ORGANIZATION_NODE_EVIDENCE_KEY: key,
    ORGANIZATION_NODE_TASK_AUTH_TOKEN: 'entry-token', ORGANIZATION_NODE_TASK_MUTATOR_TOKEN: 'domain-token', ORGANIZATION_NODE_TASK_ORGANIZATION_ID: 'org-a', ORGANIZATION_NODE_TASK_SCOPE: 'kernel',
    ORGANIZATION_NODE_TASK_MUTATOR_URL: `http://127.0.0.1:${domainPort}/mutate`, ORGANIZATION_NODE_TASK_RECONCILER_URL: `http://127.0.0.1:${domainPort}/reconcile`,
    ORGANIZATION_NODE_TASK_REMOTE_TIMEOUT_MS: '10', ORGANIZATION_NODE_TASK_RECOVERY_POLL_MS: '5',
  };
  const argv = ['--name', 'entry-org', '--provider', 'mock', '--storage-dir', dir, '--port', '0'];
  const first = await launchServeInstance(argv, env);
  try {
    const reserve = `http://127.0.0.1:${first.port}/api/org/v1/agent-svc/tasks/keyed-mutations/reserve`;
    await expect(fetch(reserve, { method: 'POST', headers: { authorization: 'Bearer entry-token', 'content-type': 'application/json' }, body: JSON.stringify(mutation) }).then((response) => response.status)).resolves.toBe(400);
    await expect(fetch(reserve, { method: 'POST', headers: { authorization: 'Bearer wrong', 'content-type': 'application/json' }, body: JSON.stringify(mutation) }).then((response) => response.status)).resolves.toBe(401);
  } finally { await first.close(); }
  const requestsAfterShutdown = domainRequests;
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(domainRequests).toBe(requestsAfterShutdown);
  phase = 'reconcile';
  const second = await launchServeInstance(argv, env);
  try {
    const status = `http://127.0.0.1:${second.port}/api/org/v1/agent-svc/tasks/keyed-mutations/status?call_id=call-1&idempotency_key=key-1&request_sha256=${mutation.request_sha256}`;
    await expect.poll(async () => (await fetch(status, { headers: { authorization: 'Bearer entry-token' } })).json(), { timeout: 2_000 }).toMatchObject({ kind: 'receipt', receipt: { kind: 'succeeded', call_id: 'call-1' } });
  } finally {
    await second.close();
    await new Promise<void>((resolve, reject) => domain.close((error) => error === undefined ? resolve() : reject(error)));
  }
}, 30_000);
