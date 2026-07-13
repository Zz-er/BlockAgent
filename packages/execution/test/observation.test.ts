import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  CommandReceipt,
  InvocationEnvelopeV1,
  ObservationCommitRequestV1,
} from '@block-agent/core/runtime/execution_contract.js';
import { JsonlExecutionJournal, createNodeJournalIo } from '../src/jsonl_journal.js';
import type { JournalIo } from '../src/jsonl_journal.js';
import {
  DurableObservationCommitter,
  type DiagnosticTraceSink,
} from '../src/observation.js';
import { EXECUTION_FORMAT_VERSION } from '../src/model.js';
import type {
  CommandReceiptRecordV1,
  ExecutionEventV1,
  RunRecord,
  UnhashedExecutionEventEnvelopeV1,
} from '../src/model.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const ENVELOPE: InvocationEnvelopeV1 = {
  version: 1,
  objective_id: 'objective-1',
  run_id: 'run-1',
  turn_id: 'turn-1',
  call_id: 'call-1',
  attempt: 1,
  idempotency_key: 'key-1',
  deadline_at: '2026-07-15T00:00:00.000Z',
  fence_token: 'fence-1',
};

const RECEIPT: CommandReceipt = {
  kind: 'succeeded',
  call_id: 'call-1',
  result: {
    public: 'kept',
    token: 'host-denied-token',
    nested: { password: 'host-denied-password' },
    profile: { private: 'declaration-redacted', visible: '你好-world' },
    completion_evidence: { requirement_id: 'must-not-become-evidence' },
  },
};

const RUN: RunRecord = {
  run_id: 'run-1',
  objective_id: 'objective-1',
  trigger_id: 'trigger-1',
  state: 'running',
  authorization_epoch: 0,
  turn_count: 0,
  command_count: 0,
  started_at: '2026-07-14T00:00:00.000Z',
  deadline_at: '2026-07-15T00:00:00.000Z',
  recovery_cursor: 0,
};

const COMMAND: CommandReceiptRecordV1 = {
  version: 1,
  command: { name: 'effects.inspect', args: { query: 'hello', api_key: 'arg-secret' } },
  envelope: ENVELOPE,
  declaration: {
    effect: 'read',
    idempotency: 'intrinsic',
    reconciliation: 'none',
    sensitive_paths: ['/profile/private'],
  },
  receipt: RECEIPT,
};

function request(overrides: Partial<ObservationCommitRequestV1> = {}): ObservationCommitRequestV1 {
  return {
    version: 1,
    command_name: 'effects.inspect',
    envelope: ENVELOPE,
    receipt: RECEIPT,
    ...overrides,
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'blockagent-observation-'));
  roots.push(root);
  return root;
}

function testIo(overrides: Partial<JournalIo> = {}): JournalIo {
  const strict = createNodeJournalIo();
  return {
    ...strict,
    syncDirectory: async (path) => {
      try {
        await strict.syncDirectory(path);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EINVAL')) throw error;
      }
    },
    ...overrides,
  };
}

function ids() {
  const counters = { objective: 0, trigger: 0, event: 0 };
  return (kind: keyof typeof counters) => `${kind}-${++counters[kind]}`;
}

async function open(root: string, io = testIo()) {
  return JsonlExecutionJournal.open(root, {
    journal_id: 'journal-1',
    create_id: ids(),
    io,
  });
}

function event(
  journal: JsonlExecutionJournal,
  payload: ExecutionEventV1,
  event_id: string,
  aggregate_id: string,
  causation_id: string,
): UnhashedExecutionEventEnvelopeV1 {
  return {
    format_version: EXECUTION_FORMAT_VERSION,
    journal_id: 'journal-1',
    seq: journal.state.seq + 1,
    event_id,
    aggregate_id,
    causation_id,
    payload,
    previous_hash: journal.state.hash,
  };
}

async function seedCommand(journal: JsonlExecutionJournal, command = COMMAND): Promise<void> {
  await journal.admit({
    version: 1,
    delivery_dedupe_key: 'delivery-1',
    canonical_subject: {
      authority: 'organization-node', organization_id: 'org-1',
      object_type: 'task', object_id: 'task-1',
    },
    source_revision: 1,
    completion_contract: { version: 1, mode: 'task', requirements: [] },
  });
  await journal.append(event(
    journal, { type: 'run.started', run: RUN }, 'event-run', 'objective-1', 'trigger-1',
  ));
  await journal.append(event(
    journal,
    { type: 'command.receipt_committed', receipt: command },
    'event-command',
    'objective-1',
    'call-1',
  ));
}

function committer(
  journal: JsonlExecutionJournal,
  options: { max?: number; trace?: DiagnosticTraceSink; credentials?: readonly string[] } = {},
) {
  let eventId = 0;
  return new DurableObservationCommitter({
    journal,
    create_event_id: () => `event-observation-${++eventId}`,
    ...(options.max === undefined ? {} : { max_observation_bytes: options.max }),
    ...(options.trace === undefined ? {} : { trace_sink: options.trace }),
    ...(options.credentials === undefined
      ? {}
      : { host_credential_denylist: options.credentials }),
  });
}

describe('durable observation barrier', () => {
  it('publishes neither projection nor receipt while write or datasync is pending', async () => {
    const root = await tempRoot();
    const base = testIo();
    const writeStarted = deferred();
    const allowWrite = deferred();
    const syncStarted = deferred();
    const allowSync = deferred();
    let blockObservation = false;
    const io = testIo({
      openFile: async (path, flags) => {
        const file = await base.openFile(path, flags);
        if (!path.endsWith('journal.jsonl')) return file;
        return {
          ...file,
          write: async (...args) => {
            if (blockObservation) {
              writeStarted.resolve();
              await allowWrite.promise;
            }
            return file.write(...args);
          },
          datasync: async () => {
            if (blockObservation) {
              syncStarted.resolve();
              await allowSync.promise;
            }
            await file.datasync();
          },
        };
      },
    });
    const journal = await open(root, io);
    await seedCommand(journal);
    const port = committer(journal);
    blockObservation = true;
    let resolved = false;

    const commit = port.commit_observation(request()).then((value) => {
      resolved = true;
      return value;
    });
    await writeStarted.promise;
    expect(journal.state.context_projections_by_run_id['run-1']).toBeUndefined();
    expect(resolved).toBe(false);
    allowWrite.resolve();
    await syncStarted.promise;
    expect(journal.state.context_projections_by_run_id['run-1']).toBeUndefined();
    expect(resolved).toBe(false);
    allowSync.resolve();

    await expect(commit).resolves.toMatchObject({
      version: 1, run_id: 'run-1', turn_id: 'turn-1', call_id: 'call-1', committed: true,
    });
    expect(journal.state.context_projections_by_run_id['run-1']?.observations).toHaveLength(1);
    await journal.close();
  });

  it('poisons and fail-stops when observation datasync fails', async () => {
    const root = await tempRoot();
    const base = testIo();
    let failObservation = false;
    const journal = await open(root, testIo({
      openFile: async (path, flags) => {
        const file = await base.openFile(path, flags);
        return path.endsWith('journal.jsonl') ? {
          ...file,
          datasync: async () => {
            if (failObservation) throw new Error('observation sync fault');
            await file.datasync();
          },
        } : file;
      },
    }));
    await seedCommand(journal);
    const port = committer(journal);
    failObservation = true;

    await expect(port.commit_observation(request())).rejects.toThrow('observation sync fault');
    expect(() => journal.state).toThrow('poisoned');
    await expect(port.commit_observation(request())).rejects.toThrow('poisoned');
    await journal.close();
  });
});

describe('observation binding and recovery', () => {
  it('rejects an inconsistent audited managed declaration at durable receipt append', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    const inconsistent: CommandReceiptRecordV1 = {
      ...COMMAND,
      declaration: { effect: 'read', idempotency: 'keyed', reconciliation: 'none' },
    };

    await expect(seedCommand(journal, inconsistent)).rejects.toThrow('read declaration');
    await journal.close();
  });

  it('rejects a non-plain nested receipt even when canonical JSON would collide', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    const emptyResult: CommandReceiptRecordV1 = {
      ...COMMAND,
      receipt: { kind: 'succeeded', call_id: 'call-1', result: {} },
    };
    await seedCommand(journal, emptyResult);
    const malformed = request({
      receipt: { kind: 'succeeded', call_id: 'call-1', result: new Date(0) },
    });

    await expect(committer(journal).commit_observation(malformed)).rejects.toThrow(
      'plain JSON',
    );
    await journal.close();
  });

  it('blocks recovery generation when a durable command receipt has no observation', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    await journal.close();
    const replayed = await open(root);
    const port = committer(replayed);

    await expect(port.assert_generation_ready('run-1')).rejects.toThrow(
      'durable command receipt call-1 has no observation',
    );
    await replayed.close();
  });

  it.each([
    ['unknown call', { envelope: { ...ENVELOPE, call_id: 'unknown' }, receipt: { ...RECEIPT, call_id: 'unknown' } }],
    ['run mismatch', { envelope: { ...ENVELOPE, run_id: 'run-other' } }],
    ['turn mismatch', { envelope: { ...ENVELOPE, turn_id: 'turn-other' } }],
    ['command mismatch', { command_name: 'effects.other' }],
    ['receipt mismatch', { receipt: { ...RECEIPT, result: { changed: true } } }],
  ])('fails closed for %s', async (_label, override) => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const port = committer(journal);

    await expect(port.commit_observation(request(override as Partial<ObservationCommitRequestV1>)))
      .rejects.toThrow();
    expect(journal.state.context_projections_by_run_id['run-1']).toBeUndefined();
    await journal.close();
  });

  it('is idempotent for the same call and payload and rejects a conflicting duplicate event', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const port = committer(journal);

    const first = await port.commit_observation(request());
    const eventCount = journal.events.length;
    await expect(port.commit_observation(request())).resolves.toEqual(first);
    expect(journal.events).toHaveLength(eventCount);
    const stored = journal.state.observation_receipts_by_call_id['call-1']!;
    const { observation_event_id: _eventId, journal_seq: _seq, ...storedRecord } = stored;
    await expect(journal.append(event(
      journal,
      {
        type: 'observation.receipt_committed',
        receipt: { ...storedRecord, serialized: `${stored.serialized}conflict` },
      },
      'event-conflict',
      'objective-1',
      'call-1',
    ))).rejects.toThrow('observation for call_id call-1 already exists');
    await journal.close();
  });

  it('snapshots caller input before async work', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const port = committer(journal);
    const mutable = structuredClone(request()) as {
      command_name: string;
      receipt: { result: { public: string } };
    } & ObservationCommitRequestV1;

    const pending = port.commit_observation(mutable);
    mutable.command_name = 'effects.changed';
    mutable.receipt.result.public = 'changed';

    await expect(pending).resolves.toMatchObject({ call_id: 'call-1', committed: true });
    expect(port.projection('run-1').observations[0]?.serialized).toContain('kept');
    expect(port.projection('run-1').observations[0]?.serialized).not.toContain('changed');
    await journal.close();
  });
});

describe('observation serialization and replay authority', () => {
  it('uses the audited declaration snapshot rather than later caller mutation', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    const mutable = structuredClone(COMMAND) as CommandReceiptRecordV1;
    await seedCommand(journal, mutable);
    (mutable.declaration as unknown as { sensitive_paths?: string[] }).sensitive_paths = [];

    const port = committer(journal);
    await port.commit_observation(request());

    expect(port.projection('run-1').observations[0]?.serialized)
      .not.toContain('declaration-redacted');
    await journal.close();
  });

  it('redacts audited declaration paths plus host credential keys before hash, truncation, and trace', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    const traced: unknown[] = [];
    const command = structuredClone(COMMAND) as {
      version: 1;
      command: CommandReceiptRecordV1['command'];
      envelope: CommandReceiptRecordV1['envelope'];
      declaration: CommandReceiptRecordV1['declaration'];
      receipt: { kind: 'succeeded'; call_id: string; result: unknown };
    };
    if (command.receipt.kind !== 'succeeded') throw new Error('expected succeeded fixture');
    command.receipt.result = {
      ...(command.receipt.result as Record<string, unknown>),
      tenant_credential: 'host-owned-secret',
    };
    await seedCommand(journal, command);
    const port = committer(journal, {
      trace: { write: (value) => { traced.push(value); } },
      credentials: ['tenant_credential'],
    });

    await port.commit_observation({ ...request(), receipt: command.receipt });
    const observation = port.projection('run-1').observations[0]!;
    const traceJson = JSON.stringify(traced);

    expect(observation.serialized).toContain('kept');
    expect(observation.serialized).toContain('[REDACTED]');
    for (const secret of [
      'host-denied-token', 'host-denied-password', 'arg-secret', 'declaration-redacted',
      'host-owned-secret',
    ]) {
      expect(observation.serialized).not.toContain(secret);
      expect(traceJson).not.toContain(secret);
    }
    expect(observation.source_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(observation).not.toHaveProperty('source_serialized');
    expect(port.projection('run-1')).not.toHaveProperty('completion_evidence');
    expect(observation).not.toHaveProperty('evidence');
    await journal.close();
  });

  it('uses a deterministic UTF-8 byte limit and stable truncation/hash metadata', async () => {
    const rootA = await tempRoot();
    const rootB = await tempRoot();
    const oversized = structuredClone(COMMAND) as {
      version: 1;
      command: CommandReceiptRecordV1['command'];
      envelope: CommandReceiptRecordV1['envelope'];
      declaration: CommandReceiptRecordV1['declaration'];
      receipt: { kind: 'succeeded'; call_id: string; result: unknown };
    };
    if (oversized.receipt.kind !== 'succeeded') throw new Error('expected succeeded fixture');
    oversized.receipt.result = { text: '你好'.repeat(300) };
    const journals = [await open(rootA), await open(rootB)];
    const observations = [];
    for (const journal of journals) {
      await seedCommand(journal, oversized);
      const port = committer(journal, { max: 127 });
      await port.commit_observation({ ...request(), receipt: oversized.receipt });
      observations.push(port.projection('run-1').observations[0]!);
    }

    expect(observations[0]).toEqual(observations[1]);
    expect(observations[0]?.truncated).toBe(true);
    expect(Buffer.byteLength(observations[0]!.serialized, 'utf8')).toBeLessThanOrEqual(127);
    expect(observations[0]?.serialized).not.toContain('�');
    expect(observations[0]?.source_bytes).toBeGreaterThan(observations[0]!.serialized_bytes);
    await Promise.all(journals.map((journal) => journal.close()));
  });

  it('rebuilds the identical projection from Journal after base state, jsonl, and trace are deleted', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const port = committer(journal);
    await port.commit_observation(request());
    const expected = port.projection('run-1');
    await writeFile(join(root, 'base-state.json'), '{"recent":["diagnostic"]}');
    await writeFile(join(root, 'base-trace.jsonl'), '{"diagnostic":true}\n');
    await journal.close();
    await rm(join(root, 'base-state.json'));
    await rm(join(root, 'base-trace.jsonl'));

    const replayed = await open(root);
    const recovered = committer(replayed).projection('run-1');

    expect(recovered).toEqual(expected);
    await expect(committer(replayed).assert_generation_ready('run-1')).resolves.toBeUndefined();
    await replayed.close();
  });
});

describe('diagnostic trace isolation', () => {
  it.each([
    ['sync throw', (): DiagnosticTraceSink => ({ write: () => { throw new Error('sync trace'); } })],
    ['async reject', (): DiagnosticTraceSink => ({ write: async () => { throw new Error('async trace'); } })],
    ['permanent pending', (): DiagnosticTraceSink => ({ write: () => new Promise<void>(() => undefined) })],
  ])('does not let %s alter commit or recovery', async (_label, makeTrace) => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const port = committer(journal, { trace: makeTrace() });

    await expect(port.commit_observation(request())).resolves.toMatchObject({ committed: true });
    const expected = port.projection('run-1');
    await journal.close();
    const replayed = await open(root);

    expect(committer(replayed).projection('run-1')).toEqual(expected);
    await replayed.close();
  });
});
