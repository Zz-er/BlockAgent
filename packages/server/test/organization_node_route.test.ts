import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, test } from 'vitest';
import { managedRequestDigest } from '@block-agent/core/app/managed.js';
import type { ManagedExternalDispatch } from '@block-agent/core/app/types.js';
import {
  createOrganizationTaskNodeComposition,
  DurableOrganizationTaskAuthority,
} from '@block-agent/app-organization_assistant/task_authority.js';
import { serve } from '@block-agent/server/serve.js';
import { mockConfig } from './_support.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))));

const envelope = {
  version: 1 as const, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', call_id: 'call-1',
  attempt: 1, idempotency_key: 'key-1', deadline_at: '2026-07-14T12:00:00.000Z', fence_token: 'epoch-1',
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
