import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ContextBlobStore } from '../src/blob_store.js';
import { JournalExecutionQueryPort } from '../src/execution_query_port.js';
import { createExecutionState, type ExecutionState, type KernelTurnContextRecordV1 } from '../src/model.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'block-agent-query-context-'));
  roots.push(root);
  const blobs = await ContextBlobStore.open(root, { io: {
    mkdir: async () => undefined,
    inspectDirectory: async () => undefined,
    syncDirectoryStrict: async () => undefined,
  } });
  const content = Buffer.from(JSON.stringify([{ tier: 'stable', rendered: 'provider payload must not escape', cache_boundary: true }]));
  const ref = await blobs.put(content);
  const context: KernelTurnContextRecordV1 = {
    version: 1, objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1',
    content_sha256: ref.sha256, content_bytes: ref.length, projection_sha256: 'a'.repeat(64),
    storage: 'deferred_blob_v1', authority_fingerprint_sha256: 'b'.repeat(64), journal_seq: 1,
  };
  const state = { ...createExecutionState(), kernel_context_by_turn_id: { [context.turn_id]: context } } as ExecutionState;
  return { root, blobs, context, port: new JournalExecutionQueryPort('agent-a', 'org-a', () => state, blobs) };
}

describe('JournalExecutionQueryPort context projection', () => {
  it('loads a selected context blob but returns only an allowlisted shape', async () => {
    const { context, port } = await fixture();
    const view = await port.read_context(context);
    expect(view).toEqual({ version: 1, content_sha256: context.content_sha256, content_bytes: context.content_bytes, segments: [{ tier: 'stable', rendered_bytes: 32, cache_boundary: true }] });
    expect(JSON.stringify(view)).not.toContain('provider payload');
  });

  it('fails closed for a missing or corrupt selected context blob', async () => {
    const { root, context, port } = await fixture();
    await writeFile(join(root, `${context.content_sha256}.blob`), 'corrupt');
    await expect(port.read_context(context)).rejects.toThrow(/length mismatch|hash mismatch/);
    await rm(join(root, `${context.content_sha256}.blob`));
    await expect(port.read_context(context)).rejects.toThrow();
  });
});
