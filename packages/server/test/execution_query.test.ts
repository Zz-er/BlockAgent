import { describe, expect, it } from 'vitest';

import { ExecutionQueryService } from '../src/execution_query.js';
import type { ExecutionQueryPort, ExecutionQuerySnapshot } from '@block-agent/execution/execution_query_port.js';

const snapshot: ExecutionQuerySnapshot = {
  instance_id: 'agent-a',
  organization_id: 'org-a',
  cursor: 7,
  objectives: [
    {
      objective_id: 'objective-1', canonical_key: 'raw-authority-target',
      subject: { authority: 'org', organization_id: 'org-a', object_type: 'task', object_id: 'private-target' },
      admitted_source_revision: 1, completion: { version: 1, mode: 'task', requirements: [] }, state: 'running',
    },
  ],
  runs: [
    { run_id: 'run-1', objective_id: 'objective-1', trigger_id: 'trigger-1', state: 'running', authorization_epoch: 1, turn_count: 1, command_count: 1, started_at: '2026-07-14T00:00:00.000Z', deadline_at: '2026-07-14T00:01:00.000Z', recovery_cursor: 0 },
  ],
  turns: [
    { version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', turn_index: 1, state: 'started', authority_fingerprint_sha256: 'a'.repeat(64), journal_seq: 4 },
  ],
  commands: [
    { version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', call_id: 'call-1', ordinal: 1, call: { id: 'call-1', name: 'task.update', args: { secret: 'synthetic-sensitive-value', path: 'C:/private' } }, declaration: {} as never, envelope: {} as never, state: 'prepared', attempt: 1, authorization_epoch: 1, authority_fingerprint_sha256: 'a'.repeat(64), journal_seq: 5 },
  ],
  contexts: [
    { version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', content_sha256: 'b'.repeat(64), content_bytes: 10, projection_sha256: 'c'.repeat(64), storage: 'deferred_blob_v1', authority_fingerprint_sha256: 'a'.repeat(64), journal_seq: 6 },
  ],
};

const port: ExecutionQueryPort = {
  instance_id: 'agent-a',
  organization_id: 'org-a',
  snapshot: async () => structuredClone(snapshot),
};

describe('ExecutionQueryService', () => {
  it('serves a bounded, redacted objective page with an authenticated cursor', async () => {
    const service = new ExecutionQueryService(port, { token: 'query-token', max_page_size: 1 });
    const first = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'objective', limit: 99 });

    expect(first.status).toBe(200);
    expect(first.body.items ?? []).toHaveLength(1);
    expect((first.body.items ?? [])[0]).toMatchObject({ objective_id: 'objective-1', canonical_key: '[redacted]' });
    expect(JSON.stringify(first.body)).not.toContain('private-target');
    expect(first.body.next_cursor).toBeUndefined();
  });

  it('rejects forged, cross-scope, and stale-snapshot cursors before exposing data', async () => {
    const service = new ExecutionQueryService(port, { token: 'query-token' });
    const first = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'run', limit: 1 });
    const cursor = first.body.next_cursor!;

    await expect(service.query({ token: 'query-token', instance_id: 'agent-b', organization_id: 'org-a', surface: 'run', cursor }))
      .resolves.toMatchObject({ status: 403 });
    await expect(service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'run', cursor: `${cursor}x` }))
      .resolves.toMatchObject({ status: 400 });
  });

  it('returns stable not-found and never includes command args, paths, or secrets', async () => {
    const service = new ExecutionQueryService(port, { token: 'query-token' });
    const missing = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'context', run_id: 'missing' });
    const commands = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'command', run_id: 'run-1' });

    expect(missing).toMatchObject({ status: 404, body: { error: 'not_found' } });
    expect(JSON.stringify(commands.body)).not.toContain('synthetic-sensitive-value');
    expect(JSON.stringify(commands.body)).not.toContain('C:/private');
  });
});
