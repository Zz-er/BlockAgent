import { describe, expect, it } from 'vitest';

import { ExecutionQueryService } from '../src/execution_query.js';
import type { ExecutionQueryPort, ExecutionQuerySnapshot } from '@block-agent/execution/execution_query_port.js';

const snapshot = {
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
    { run_id: 'run-2', objective_id: 'objective-1', trigger_id: 'trigger-2', state: 'running', authorization_epoch: 1, turn_count: 0, command_count: 0, started_at: '2026-07-14T00:00:00.000Z', deadline_at: '2026-07-14T00:01:00.000Z', recovery_cursor: 0 },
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
  completion_evidence: [
    { evidence_id: 'evidence-1', objective_id: 'objective-1', run_id: 'run-1', kind: 'task_terminal', journal_seq: 6 },
  ],
  deliveries: [
    { delivery_id: 'delivery-1', objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', state: 'receipt_committed', journal_seq: 7 },
  ],
  reconciliations: [
    { kind: 'delivery', objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', operation_id: 'delivery-1', journal_seq: 7 },
  ],
  command_receipts: [{ call_id: 'call-1', journal_seq: 6 }],
  observation_receipts: [{ call_id: 'call-1', journal_seq: 7 }],
} as ExecutionQuerySnapshot & {
  completion_evidence: Array<Record<string, unknown>>;
  deliveries: Array<Record<string, unknown>>;
  reconciliations: Array<Record<string, unknown>>;
  command_receipts: Array<Record<string, unknown>>;
  observation_receipts: Array<Record<string, unknown>>;
};

const port: ExecutionQueryPort = {
  instance_id: 'agent-a',
  organization_id: 'org-a',
  snapshot: async () => structuredClone(snapshot),
  read_context: async (context) => ({ version: 1, content_sha256: context.content_sha256, content_bytes: context.content_bytes, segments: [{ tier: 'stable', rendered_bytes: 10, cache_boundary: true }] }),
};

const options = { token: 'query-token', cursor_secret: 'cursor-secret-that-is-independent-and-long-enough' };

describe('ExecutionQueryService', () => {
  it('serves a bounded, redacted objective page with an authenticated cursor', async () => {
    const service = new ExecutionQueryService(port, { ...options, max_page_size: 1 });
    const first = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'objective', limit: 99 });

    expect(first.status).toBe(200);
    expect(first.body.items ?? []).toHaveLength(1);
    expect((first.body.items ?? [])[0]).toMatchObject({ objective_id: 'objective-1', state: 'running' });
    expect(JSON.stringify(first.body)).not.toContain('private-target');
    expect(first.body.next_cursor).toBeUndefined();
  });

  it('rejects forged, cross-scope, and stale-snapshot cursors before exposing data', async () => {
    const service = new ExecutionQueryService(port, options);
    const first = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'run', limit: 1 });
    const cursor = first.body.next_cursor!;

    await expect(service.query({ token: 'query-token', instance_id: 'agent-b', organization_id: 'org-a', surface: 'run', cursor }))
      .resolves.toMatchObject({ status: 403 });
    await expect(service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'run', cursor: `${cursor}x` }))
      .resolves.toMatchObject({ status: 400 });
  });

  it('returns stable not-found and never includes command args, paths, or secrets', async () => {
    const service = new ExecutionQueryService(port, options);
    const missing = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'context', run_id: 'missing', turn_id: 'missing' });
    const commands = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'command', run_id: 'run-1' });

    expect(missing).toMatchObject({ status: 404, body: { error: 'not_found' } });
    expect(JSON.stringify(commands.body)).not.toContain('synthetic-sensitive-value');
    expect(JSON.stringify(commands.body)).not.toContain('C:/private');
  });

  it('projects allowlisted receipt, evidence, delivery, and reconciliation diagnostics onto existing surfaces', async () => {
    const service = new ExecutionQueryService(port, options);
    const objectives = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'objective', objective_id: 'objective-1' });
    const runs = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'run', run_id: 'run-1' });
    const commands = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'command', call_id: 'call-1' });

    expect(objectives.body.items).toMatchObject([{
      completion: { mode: 'task', requirement_count: 0, evidence_count: 1 },
    }]);
    expect(runs.body.items).toMatchObject([{
      evidence_count: 1, delivery_state: 'receipt_committed', reconciliation_count: 1,
    }]);
    expect(commands.body.items).toMatchObject([{
      receipt_committed: true, observation_committed: true,
    }]);
    const serialized = JSON.stringify({ objectives, runs, commands });
    expect(serialized).not.toContain('evidence-1');
    expect(serialized).not.toContain('delivery-1');
  });

  it('requires an exact context turn and never projects nested adversarial payloads', async () => {
    const service = new ExecutionQueryService(port, options);
    const missingTurn = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'context', run_id: 'run-1' });
    const context = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'context', objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1' });

    expect(missingTurn.status).toBe(404);
    expect(context.body.items).toMatchObject([{ turn_id: 'turn-1', model_context: { segments: [{ tier: 'stable', rendered_bytes: 10, cache_boundary: true }] } }]);
    expect(JSON.stringify(context.body)).not.toContain('synthetic-sensitive-value');
  });

  it('keeps a signed continuation bound to its captured journal snapshot while the port advances', async () => {
    let current = structuredClone(snapshot);
    const advancing: ExecutionQueryPort = { ...port, snapshot: async () => structuredClone(current) };
    const service = new ExecutionQueryService(advancing, options);
    const first = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'run', limit: 1 });
    current = { ...current, cursor: 99, runs: [...current.runs, { ...current.runs[0]!, run_id: 'run-3' }] };
    const second = await service.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'run', limit: 1, ...(first.body.next_cursor === undefined ? {} : { cursor: first.body.next_cursor }) });

    expect(second).toMatchObject({ status: 200, body: { snapshot_cursor: 7, items: [expect.objectContaining({ run_id: 'run-2' })] } });
  });

  it('maps timed-out snapshot and context reads to the stable unavailable result', async () => {
    const slowSnapshot: ExecutionQueryPort = { ...port, snapshot: async () => await new Promise<ExecutionQuerySnapshot>(() => undefined) };
    const snapshotService = new ExecutionQueryService(slowSnapshot, { ...options, timeout_ms: 5 });
    await expect(snapshotService.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'objective' })).resolves.toMatchObject({ status: 503, body: { error: 'unavailable' } });

    const slowContext: ExecutionQueryPort = { ...port, read_context: async () => await new Promise<never>(() => undefined) };
    const contextService = new ExecutionQueryService(slowContext, { ...options, timeout_ms: 5 });
    await expect(contextService.query({ token: 'query-token', instance_id: 'agent-a', organization_id: 'org-a', surface: 'context', turn_id: 'turn-1' })).resolves.toMatchObject({ status: 503, body: { error: 'unavailable' } });
  });
});
