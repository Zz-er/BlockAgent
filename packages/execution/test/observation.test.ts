import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type {
  CommandReceipt,
  InvocationEnvelopeV1,
  ObservationCommitRequestV1,
} from '@block-agent/core/runtime/execution_contract.js';
import { AgentRuntime } from '@block-agent/core/runtime/agent_runtime.js';
import { MockProvider } from '@block-agent/core/provider/mock.js';
import type { ModelProvider, SendOpts } from '@block-agent/core/provider/types.js';
import type { BuilderRegistry } from '@block-agent/core/app/types.js';
import type { Operations, RenderedPrompt, Renderer } from '@block-agent/core/core/types.js';
import { JsonlExecutionJournal, createNodeJournalIo } from '../src/jsonl_journal.js';
import type { JournalIo } from '../src/jsonl_journal.js';
import { ExecutionJournal } from '../src/journal.js';
import {
  DurableObservationCommitter,
  type DiagnosticTraceSink,
} from '../src/observation.js';
import {
  createObservationAppendAuthority,
  type ObservationAppendAuthority,
} from '../src/observation_authority.js';
import {
  createKernelExecutionAuthority,
  issueKernelOutcomeHandle,
  type KernelExecutionAuthority,
  type KernelOutcomeHandle,
} from '../src/kernel_authority.js';
import { EXECUTION_FORMAT_VERSION } from '../src/model.js';
import type {
  CommandReceiptRecordV1,
  ExecutionEventV1,
  ProjectedObservationV1,
  RunRecord,
  UnhashedExecutionEventEnvelopeV1,
} from '../src/model.js';

const roots: string[] = [];
const authorityByJournal = new WeakMap<JsonlExecutionJournal, ObservationAppendAuthority>();
const outcomeByJournal = new WeakMap<JsonlExecutionJournal, KernelOutcomeHandle>();
const kernelByJournal = new WeakMap<JsonlExecutionJournal, KernelExecutionAuthority>();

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
  command: {
    name: 'effects.inspect',
    args: {
      query: 'hello', api_key: 'arg-secret',
      profile: { private: 'arg-declaration-redacted', visible: 'arg-visible' },
    },
  },
  envelope: ENVELOPE,
  declaration: {
    effect: 'read',
    idempotency: 'intrinsic',
    reconciliation: 'none',
    sensitive_paths: ['/profile/private'],
  },
  sanitization: { version: 1, credential_keys: [] },
  receipt: RECEIPT,
};

function request(overrides: Partial<ObservationCommitRequestV1> = {}): ObservationCommitRequestV1 {
  return {
    version: 1,
    call_id: 'call-1',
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

async function open(
  root: string,
  io = testIo(),
  authorityOptions: {
    declaration?: CommandReceiptRecordV1['declaration'];
    credentials?: readonly string[];
  } = {},
) {
  const authority = createObservationAppendAuthority({
    managed_declarations: {
      'effects.inspect': authorityOptions.declaration ?? COMMAND.declaration,
    },
    ...(authorityOptions.credentials === undefined
      ? {}
      : { host_credential_denylist: authorityOptions.credentials }),
  });
  const kernel = createKernelExecutionAuthority({
    authority_id: 'observation-kernel', authority_version: 1,
    semantics_sha256: '9'.repeat(64),
  });
  const journal = await JsonlExecutionJournal.open(root, {
    journal_id: 'journal-1',
    create_id: ids(),
    io,
    observation_authority: authority,
    kernel_authority: kernel,
  });
  authorityByJournal.set(journal, authority);
  outcomeByJournal.set(journal, issueKernelOutcomeHandle(kernel));
  kernelByJournal.set(journal, kernel);
  return journal;
}

function authorityOf(journal: JsonlExecutionJournal): ObservationAppendAuthority {
  const authority = authorityByJournal.get(journal);
  if (authority === undefined) throw new Error('test journal authority is unavailable');
  return authority;
}

function kernelOf(journal: JsonlExecutionJournal): KernelExecutionAuthority {
  const authority = kernelByJournal.get(journal);
  if (authority === undefined) throw new Error('test Kernel authority is unavailable');
  return authority;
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

async function seedRun(journal: JsonlExecutionJournal): Promise<void> {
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
  const outcome = outcomeByJournal.get(journal);
  if (outcome === undefined) throw new Error('test Kernel outcome handle is unavailable');
  await journal.commitKernelEvent(outcome, 'outcome', {
    event_id: 'event-run', aggregate_id: 'objective-1', causation_id: 'trigger-1',
    payload: { type: 'run.started', run: RUN },
  });
}

async function seedCommand(journal: JsonlExecutionJournal, command = COMMAND): Promise<void> {
  await seedRun(journal);
  const port = new DurableObservationCommitter({
    journal,
    authority: authorityOf(journal),
    create_event_id: () => 'event-command',
  });
  await port.commit_command_receipt({
    version: 1,
    command: command.command,
    envelope: command.envelope,
    receipt: command.receipt,
  });
}

function controlledCommitter(
  journal: JsonlExecutionJournal,
  declaration: CommandReceiptRecordV1['declaration'],
  options: { max?: number; trace?: DiagnosticTraceSink; credentials?: readonly string[] } = {},
) {
  let eventId = 0;
  return new DurableObservationCommitter({
    journal,
    authority: authorityOf(journal),
    create_event_id: () => `event-controlled-${++eventId}`,
    ...(options.max === undefined ? {} : { max_observation_bytes: options.max }),
    ...(options.trace === undefined ? {} : { trace_sink: options.trace }),
  });
}

function committer(
  journal: JsonlExecutionJournal,
  options: { max?: number; trace?: DiagnosticTraceSink; credentials?: readonly string[] } = {},
) {
  let eventId = 0;
  return new DurableObservationCommitter({
    journal,
    authority: authorityOf(journal),
    create_event_id: () => `event-observation-${++eventId}`,
    ...(options.max === undefined ? {} : { max_observation_bytes: options.max }),
    ...(options.trace === undefined ? {} : { trace_sink: options.trace }),
  });
}

describe('durable observation barrier', () => {
  it('awaits an authoritative command-receipt observer on new and replayed receipts', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const observed: string[] = [];
    let event = 0;
    const port = new DurableObservationCommitter({
      journal, authority: authorityByJournal.get(journal)!, create_event_id: () => `observer-${++event}`,
      command_receipt_observer: { observe: async (receipt) => { observed.push(receipt.command_receipt_event_id); } },
    });
    const input = { version: 1 as const, command: COMMAND.command, envelope: ENVELOPE, receipt: RECEIPT };
    const replay = await port.commit_command_receipt(input);
    await port.commit_command_receipt(input);
    expect(observed).toEqual([replay.command_receipt_event_id, replay.command_receipt_event_id]);
    await journal.close();
  });
  it('holds the authority queue across generation so a concurrent receipt cannot cross', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const port = committer(journal);
    await port.commit_observation(request());
    const entered = deferred();
    const release = deferred();

    const generation = port.with_generation_projection('run-1', async (projection) => {
      expect(projection.run_id).toBe('run-1');
      entered.resolve();
      await release.promise;
      return 'provider-finished';
    });
    await entered.promise;
    const concurrent = port.commit_command_receipt({
      version: 1,
      command: {
        name: 'effects.inspect',
        args: { profile: { private: 'second-secret', visible: 'second-visible' } },
      },
      envelope: {
        ...ENVELOPE, turn_id: 'turn-2', call_id: 'call-2', idempotency_key: 'key-2',
      },
      receipt: {
        kind: 'succeeded', call_id: 'call-2',
        result: { profile: { private: 'second-result-secret', visible: 'second-result-visible' } },
      },
    });
    await Promise.resolve();

    expect(journal.state.command_receipts_by_call_id['call-2']).toBeUndefined();
    release.resolve();
    await expect(generation).resolves.toBe('provider-finished');
    await expect(concurrent).resolves.toMatchObject({ call_id: 'call-2', committed: true });
    await journal.close();
  });

  it.each([
    ['synchronous throw', () => { throw new Error('generation consumer failed'); }],
    ['asynchronous rejection', async () => { throw new Error('generation consumer failed'); }],
  ])('releases the authority queue after a generation consumer %s', async (_label, consumer) => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const port = committer(journal);
    await port.commit_observation(request());

    await expect(port.with_generation_projection('run-1', consumer)).rejects.toThrow(
      'generation consumer failed',
    );
    await expect(port.commit_command_receipt({
      version: 1,
      command: {
        name: 'effects.inspect',
        args: { query: 'after-failure', profile: { private: 'secret', visible: 'visible' } },
      },
      envelope: {
        ...ENVELOPE, turn_id: 'turn-2', call_id: 'call-2', idempotency_key: 'key-2',
      },
      receipt: {
        kind: 'succeeded', call_id: 'call-2',
        result: { value: 'committed', profile: { private: 'secret', visible: 'visible' } },
      },
    })).resolves.toMatchObject({ call_id: 'call-2', committed: true });
    await journal.close();
  });

  it('releases a real generation lease after provider send_failed so a queued receipt continues', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const port = committer(journal);
    await port.commit_observation(request());
    const entered = deferred();
    const release = deferred();
    const baseProvider = new MockProvider([{}]);
    const provider: ModelProvider = {
      id: baseProvider.id,
      capabilities: baseProvider.capabilities,
      thinking_adapter: baseProvider.thinking_adapter,
      estimateTokens: baseProvider.estimateTokens.bind(baseProvider),
      cache_hint: baseProvider.cache_hint.bind(baseProvider),
      send: async function* (_prompt: RenderedPrompt, _options: SendOpts) {
        entered.resolve();
        await release.promise;
        throw new Error('provider transport failed');
      },
    };
    const runtime = new AgentRuntime({
      operations: { snapshot: () => ({}) } as unknown as Operations,
      renderer: {
        render: async () => ({
          segments: [], snapshot_hash: 'snapshot-1', segment_hashes: new Map(),
        }),
      },
      provider,
      registry: { registerSystemBuilder: () => undefined } as unknown as BuilderRegistry,
      execution_driver: {
        execute_admission: async () => ({ wake_seq: 1, stop_reason: 'completed', turns: 0 }),
      },
      observation_commit_port: port,
    });

    const generation = runtime.generate_turn({
      admission_id: 'admission-1', run_id: 'run-1', turn_id: 'turn-2',
    });
    await entered.promise;
    const queuedReceipt = runtime.commit_command_receipt({
      version: 1,
      command: {
        name: 'effects.inspect',
        args: { query: 'queued', profile: { private: 'secret', visible: 'visible' } },
      },
      envelope: {
        ...ENVELOPE, turn_id: 'turn-2', call_id: 'call-2', idempotency_key: 'key-2',
      },
      receipt: {
        kind: 'succeeded', call_id: 'call-2',
        result: { value: 'committed', profile: { private: 'secret', visible: 'visible' } },
      },
    });
    await Promise.resolve();
    expect(journal.state.command_receipts_by_call_id['call-2']).toBeUndefined();

    release.resolve();
    await expect(generation).resolves.toMatchObject({
      kind: 'send_failed', turn_id: 'turn-2', error: 'provider transport failed',
    });
    await expect(queuedReceipt).resolves.toMatchObject({ call_id: 'call-2', committed: true });
    await journal.close();
  });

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
    let generationSettled = false;
    const generation = port.with_generation_projection('run-1', async (value) => value).then(
      (value) => { generationSettled = true; return value; },
      (error: unknown) => { generationSettled = true; throw error; },
    );
    await Promise.resolve();
    expect(journal.state.context_projections_by_run_id['run-1']).toBeUndefined();
    expect(resolved).toBe(false);
    expect(generationSettled).toBe(false);
    allowWrite.resolve();
    await syncStarted.promise;
    expect(journal.state.context_projections_by_run_id['run-1']).toBeUndefined();
    expect(resolved).toBe(false);
    expect(generationSettled).toBe(false);
    allowSync.resolve();

    await expect(commit).resolves.toMatchObject({
      version: 1, run_id: 'run-1', turn_id: 'turn-1', call_id: 'call-1', committed: true,
    });
    await expect(generation).resolves.toMatchObject({ run_id: 'run-1' });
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
    await expect(port.with_generation_projection('run-1', async (value) => value)).rejects.toThrow(
      'poisoned',
    );
    await expect(port.commit_command_receipt({
      version: 1,
      command: {
        name: 'effects.inspect',
        args: { query: 'after-poison', profile: { private: 'secret', visible: 'visible' } },
      },
      envelope: {
        ...ENVELOPE, turn_id: 'turn-2', call_id: 'call-2', idempotency_key: 'key-2',
      },
      receipt: {
        kind: 'succeeded', call_id: 'call-2',
        result: { value: 'blocked', profile: { private: 'secret', visible: 'visible' } },
      },
    })).rejects.toThrow('poisoned');
    await journal.close();
  });
});

describe('observation binding and recovery', () => {
  it.each([
    ['truncated flag mismatch', (record: Record<string, unknown>) => {
      record.truncated = true;
      record.source_bytes = record.serialized_bytes;
    }, /truncated/],
    ['invalid serialized JSON', (record: Record<string, unknown>) => {
      record.serialized = '{invalid';
      record.serialized_bytes = Buffer.byteLength('{invalid');
      record.source_bytes = Buffer.byteLength('{invalid');
      record.source_sha256 = createHash('sha256').update('{invalid').digest('hex');
    }, /valid JSON/],
    ['missing minimum binding', (record: Record<string, unknown>) => {
      const serialized = JSON.stringify({ version: 1, truncated: false });
      record.serialized = serialized;
      record.serialized_bytes = Buffer.byteLength(serialized);
      record.source_bytes = Buffer.byteLength(serialized);
      record.source_sha256 = createHash('sha256').update(serialized).digest('hex');
    }, /minimum structure/],
  ])('rejects observation event with %s', async (_label, mutate, expected) => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const serialized = JSON.stringify({
      version: 1,
      run_id: 'run-1', turn_id: 'turn-1', call_id: 'call-1',
      command: { name: 'effects.inspect', args: {} },
      receipt: { kind: 'succeeded', result: {} },
      truncated: false,
    });
    const record: Record<string, unknown> = {
      version: 1,
      objective_id: 'objective-1', run_id: 'run-1', turn_id: 'turn-1', call_id: 'call-1',
      command_name: 'effects.inspect', command_receipt_event_id: 'event-command',
      serialized,
      serialized_bytes: Buffer.byteLength(serialized),
      source_bytes: Buffer.byteLength(serialized),
      source_sha256: createHash('sha256').update(serialized).digest('hex'),
      truncated: false,
    };
    mutate(record);

    await expect(journal.append_authoritative(authorityOf(journal), event(
      journal,
      { type: 'observation.receipt_committed', receipt: record as never },
      'event-malformed-observation', 'objective-1', 'call-1',
    ))).rejects.toThrow(expected);
    await journal.close();
  });

  it('rejects an inconsistent managed declaration while creating authority', async () => {
    const root = await tempRoot();
    await expect(open(root, testIo(), {
      declaration: { effect: 'read', idempotency: 'keyed', reconciliation: 'none' },
    })).rejects.toThrow('inconsistent');
  });

  it('rejects a non-plain nested receipt even when canonical JSON would collide', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedRun(journal);
    const port = controlledCommitter(journal, COMMAND.declaration);
    await expect(port.commit_command_receipt({
      version: 1,
      command: { name: 'effects.inspect', args: {} },
      envelope: ENVELOPE,
      receipt: { kind: 'succeeded', call_id: 'call-1', result: new Date(0) },
    })).rejects.toThrow(
      'plain JSON',
    );
    expect(journal.state.command_receipts_by_call_id['call-1']).toBeUndefined();
    await journal.close();
  });

  it('rejects observation callers that try to inject receipt or declaration data', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const malformed = {
      version: 1, call_id: 'call-1', receipt: RECEIPT, declaration: COMMAND.declaration,
    } as unknown as ObservationCommitRequestV1;

    await expect(committer(journal).commit_observation(malformed)).rejects.toThrow(
      'invalid shape',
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

    await expect(port.with_generation_projection('run-1', async (value) => value)).rejects.toThrow(
      'durable command receipt call-1 has no observation',
    );
    await replayed.close();
  });

  it('reopened Journal blocks the production runtime before provider consumption', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    await journal.close();
    const replayed = await open(root);
    const provider = new MockProvider([{}]);
    const runtime = new AgentRuntime({
      operations: {
        snapshot: () => { throw new Error('snapshot must not run before readiness'); },
      } as unknown as Operations,
      renderer: {
        render: async () => { throw new Error('render must not run before readiness'); },
      } as Renderer,
      provider,
      registry: {
        registerSystemBuilder: () => undefined,
      } as unknown as BuilderRegistry,
      execution_driver: {
        execute_admission: async (admission_id, execution) => {
          await execution.generate_turn({
            admission_id, run_id: 'run-1', turn_id: 'turn-recovered',
          });
          return { wake_seq: 1, stop_reason: 'completed', turns: 1 };
        },
      },
      observation_commit_port: committer(replayed),
    });

    await expect(runtime.on_wake({
      kind: 'execution_admission', admission_id: 'trigger-recovered',
    })).rejects.toThrow('durable command receipt call-1 has no observation');
    expect(provider.turns_consumed).toBe(0);
    await replayed.close();
  });

  it('fails closed for an unknown call', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const port = committer(journal);

    await expect(port.commit_observation(request({ call_id: 'unknown' })))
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
    await expect(journal.append_authoritative(authorityOf(journal), event(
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
    const mutable = structuredClone(request()) as { version: 1; call_id: string };

    const pending = port.commit_observation(mutable);
    mutable.call_id = 'changed';

    await expect(pending).resolves.toMatchObject({ call_id: 'call-1', committed: true });
    expect(port.projection('run-1').observations[0]?.serialized).toContain('kept');
    expect(port.projection('run-1').observations[0]?.serialized).not.toContain('changed');
    await journal.close();
  });
});

describe('observation serialization and replay authority', () => {
  it.each([
    ['missing authority', undefined, /observation authority/],
    ['mismatched authority', createObservationAppendAuthority({
      managed_declarations: {
        'effects.inspect': { effect: 'read', idempotency: 'intrinsic', reconciliation: 'none' },
      },
    }), /does not match observation authority/],
  ])('rejects constructor replay with %s', async (_label, authority, expected) => {
    const root = await tempRoot();
    const source = await open(root);
    await seedCommand(source);
    await committer(source).commit_observation(request());
    const initialEvents = source.events;
    const kernel = kernelOf(source);
    await source.close();

    expect(() => new ExecutionJournal({
      journal_id: 'journal-1', create_id: ids(), hash_event: () => 'unused',
      initial_events: initialEvents,
      kernel_authority: kernel,
      ...(authority === undefined ? {} : { observation_authority: authority }),
    })).toThrow(expected);
  });

  it('rejects observation-only constructor replay without authority before reducer binding', async () => {
    const root = await tempRoot();
    const source = await open(root);
    await seedCommand(source);
    await committer(source).commit_observation(request());
    const observation = source.events.find(
      (candidate) => candidate.payload.type === 'observation.receipt_committed',
    )!;
    await source.close();

    expect(() => new ExecutionJournal({
      journal_id: 'journal-1', create_id: ids(), hash_event: () => 'unused',
      initial_events: [observation],
    })).toThrow('observation authority');
  });

  it('rejects observation-only constructor replay when its command is absent from the authority snapshot', async () => {
    const root = await tempRoot();
    const source = await open(root);
    await seedCommand(source);
    await committer(source).commit_observation(request());
    const observation = source.events.find(
      (candidate) => candidate.payload.type === 'observation.receipt_committed',
    )!;
    await source.close();
    const mismatched = createObservationAppendAuthority({
      managed_declarations: {
        'other.inspect': { effect: 'read', idempotency: 'intrinsic', reconciliation: 'none' },
      },
    });

    expect(() => new ExecutionJournal({
      journal_id: 'journal-1', create_id: ids(), hash_event: () => 'unused',
      initial_events: [observation], observation_authority: mismatched,
    })).toThrow('observation receipt command does not match observation authority');
  });

  it('snapshots once before generic-lane classification so a changing type getter cannot bypass it', async () => {
    const root = await tempRoot();
    const source = await open(root);
    await seedCommand(source);
    const authority = authorityOf(source);
    const kernel = kernelOf(source);
    const initialEvents = source.events;
    const stored = source.state.command_receipts_by_call_id['call-1']!;
    const { command_receipt_event_id: _eventId, journal_seq: _seq, ...record } = stored;
    await source.close();
    const direct = new ExecutionJournal({
      journal_id: 'journal-1', create_id: ids(), hash_event: () => 'hash-next',
      initial_events: initialEvents, observation_authority: authority, kernel_authority: kernel,
    });
    let reads = 0;
    const payload = {
      get type() {
        reads += 1;
        return reads === 1 ? 'run.started' : 'command.receipt_committed';
      },
      receipt: {
        ...record,
        envelope: {
          ...record.envelope, turn_id: 'turn-2', call_id: 'call-2', idempotency_key: 'key-2',
        },
        receipt: { ...record.receipt, call_id: 'call-2' },
      },
    };
    const candidate = {
      format_version: EXECUTION_FORMAT_VERSION,
      journal_id: 'journal-1', seq: direct.state.seq + 1, event_id: 'event-changing-type',
      aggregate_id: 'objective-1', causation_id: 'call-2', payload,
      previous_hash: direct.state.hash,
    } as unknown as UnhashedExecutionEventEnvelopeV1;

    await expect(direct.appendEvent(candidate)).rejects.toThrow();
    expect(direct.state.command_receipts_by_call_id['call-2']).toBeUndefined();
    expect(reads).toBe(1);
  });

  it('keeps the append capability non-serializable', () => {
    const authority = createObservationAppendAuthority({
      managed_declarations: { 'effects.inspect': COMMAND.declaration },
    });
    expect(() => JSON.stringify(authority)).toThrow();
  });

  it('rejects self-attested managed receipts on the generic append lane before write', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedRun(journal);
    const forged: CommandReceiptRecordV1 = {
      version: 1,
      command: {
        name: 'effects.inspect',
        args: { api_key: 'raw-api-key', token: 'raw-token', business_secret: 'raw-business' },
      },
      envelope: ENVELOPE,
      declaration: { effect: 'read', idempotency: 'intrinsic', reconciliation: 'none' },
      sanitization: { version: 1, credential_keys: [] },
      receipt: {
        kind: 'succeeded', call_id: 'call-1',
        result: { api_key: 'raw-result-key', business_secret: 'raw-result-business' },
      },
    };

    const outcome = await journal.append(event(
      journal,
      { type: 'command.receipt_committed', receipt: forged },
      'event-self-attested', 'objective-1', 'call-1',
    )).then(() => 'resolved', (error: unknown) => (error as Error).message);
    await journal.close();

    expect(outcome).toMatch(/authoritative append capability/);
    const raw = await readFile(join(root, 'journal.jsonl'), 'utf8');
    for (const secret of [
      'raw-api-key', 'raw-token', 'raw-business', 'raw-result-key', 'raw-result-business',
    ]) expect(raw).not.toContain(secret);
  });

  it('rejects the wrong capability on the authoritative managed append lane', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedRun(journal);

    const outcome = await Promise.resolve().then(() => (
      journal as JsonlExecutionJournal & {
        append_authoritative(authority: object, value: UnhashedExecutionEventEnvelopeV1): Promise<unknown>;
      }
    ).append_authoritative({}, event(
      journal,
      { type: 'command.receipt_committed', receipt: COMMAND },
      'event-wrong-capability', 'objective-1', 'call-1',
    ))).then(() => 'resolved', (error: unknown) => (error as Error).message);
    await journal.close();

    expect(outcome).toMatch(/authoritative append capability/);
  });

  it('rejects observation receipts on the generic append lane', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const port = committer(journal);
    await port.commit_observation(request());
    const stored = journal.state.observation_receipts_by_call_id['call-1']!;
    const { observation_event_id: _eventId, journal_seq: _seq, ...record } = stored;

    await expect(journal.append(event(
      journal,
      { type: 'observation.receipt_committed', receipt: record },
      'event-generic-observation', 'objective-1', 'call-1',
    ))).rejects.toThrow('authoritative append capability');
    await journal.close();
  });

  it('rejects replay when event metadata does not match the reopened authority snapshot', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedCommand(journal);
    const kernel = kernelOf(journal);
    await journal.close();
    const mismatched = createObservationAppendAuthority({
      managed_declarations: {
        'effects.inspect': { effect: 'read', idempotency: 'intrinsic', reconciliation: 'none' },
      },
    });

    await expect(JsonlExecutionJournal.open(root, {
      journal_id: 'journal-1', create_id: ids(), io: testIo(),
      observation_authority: mismatched,
      kernel_authority: kernel,
    })).rejects.toThrow('does not match observation authority');
  });

  it('rejects a forged raw command receipt event before Journal persistence', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await seedRun(journal);
    const forged = {
      ...COMMAND,
      sanitization: { version: 1, credential_keys: ['api_key', 'token'] },
    };
    const before = journal.events.length;

    await expect(journal.append(event(
      journal,
      { type: 'command.receipt_committed', receipt: forged as never },
      'event-forged-command', 'objective-1', 'call-1',
    ))).rejects.toThrow('authoritative append capability');
    expect(journal.events).toHaveLength(before);
    await journal.close();
  });

  it('sanitizes raw args and result before any Journal, snapshot, projection, or trace write', async () => {
    const root = await tempRoot();
    const declaration = {
      effect: 'read', idempotency: 'intrinsic', reconciliation: 'none',
      sensitive_paths: ['/profile/private'],
    } as const;
    const journal = await open(root, testIo(), {
      declaration,
      credentials: ['tenant_credential'],
    });
    await seedRun(journal);
    const traced: unknown[] = [];
    const port = controlledCommitter(journal, declaration, {
      credentials: ['tenant_credential'],
      trace: { write: (value) => { traced.push(value); } },
    });
    const rawArgs = {
      query: 'hello', token: 'args-token', tenant_credential: 'args-tenant',
      profile: { private: 'args-private', visible: 'args-visible' },
    };
    const rawReceipt: CommandReceipt = {
      kind: 'succeeded', call_id: 'call-1',
      result: {
        token: 'result-token', tenant_credential: 'result-tenant',
        profile: { private: 'result-private', visible: 'result-visible' },
      },
    };

    await port.commit_command_receipt({
      version: 1,
      command: { name: 'effects.inspect', args: rawArgs },
      envelope: ENVELOPE,
      receipt: rawReceipt,
    });
    await port.commit_observation({ version: 1, call_id: 'call-1' });
    await journal.writeSnapshot();

    const authority = [
      await readFile(join(root, 'journal.jsonl'), 'utf8'),
      await readFile(join(root, 'snapshot.json'), 'utf8'),
      JSON.stringify(port.projection('run-1')),
      JSON.stringify(traced),
    ].join('\n');
    for (const secret of [
      'args-token', 'args-tenant', 'args-private',
      'result-token', 'result-tenant', 'result-private',
    ]) expect(authority).not.toContain(secret);
    expect(authority).toContain('args-visible');
    expect(authority).toContain('result-visible');
    await journal.close();
  });

  it.each([
    ['invalid pointer', ['profile/private']],
    ['missing args/result target', ['/missing']],
  ])('fails closed before append for %s', async (_label, sensitive_paths) => {
    const root = await tempRoot();
    const declaration = {
      effect: 'read', idempotency: 'intrinsic', reconciliation: 'none', sensitive_paths,
    } as const;
    const journal = await open(root, testIo(), { declaration });
    await seedRun(journal);
    const port = controlledCommitter(journal, declaration);
    const before = journal.events.length;

    await expect(port.commit_command_receipt({
      version: 1,
      command: { name: 'effects.inspect', args: { profile: {} } },
      envelope: ENVELOPE,
      receipt: { kind: 'succeeded', call_id: 'call-1', result: { profile: {} } },
    })).rejects.toThrow(/sensitive path/);
    expect(journal.events).toHaveLength(before);
    await journal.close();
  });

  it('redacts an explicitly declared rejected error before first append', async () => {
    const root = await tempRoot();
    const declaration = {
      effect: 'read', idempotency: 'intrinsic', reconciliation: 'none',
      sensitive_paths: ['/error'],
    } as const;
    const journal = await open(root, testIo(), { declaration });
    await seedRun(journal);
    const port = controlledCommitter(journal, declaration);

    await port.commit_command_receipt({
      version: 1,
      command: { name: 'effects.inspect', args: {} },
      envelope: ENVELOPE,
      receipt: { kind: 'rejected', call_id: 'call-1', error: 'raw-error-secret' },
    });

    const raw = await readFile(join(root, 'journal.jsonl'), 'utf8');
    expect(raw).not.toContain('raw-error-secret');
    expect(raw).toContain('[REDACTED]');
    await journal.close();
  });

  it('emits deterministic valid structured JSON within the UTF-8 budget', async () => {
    const rootsForRuns = [await tempRoot(), await tempRoot()];
    const serialized: string[] = [];
    for (const root of rootsForRuns) {
      const declaration = {
        effect: 'read', idempotency: 'intrinsic', reconciliation: 'none',
      } as const;
      const journal = await open(root, testIo(), { declaration });
      await seedRun(journal);
      const port = controlledCommitter(journal, declaration, { max: 320 });
      await port.commit_command_receipt({
        version: 1,
        command: { name: 'effects.inspect', args: { text: '你好'.repeat(300) } },
        envelope: ENVELOPE,
        receipt: {
          kind: 'succeeded', call_id: 'call-1', result: { text: '世界'.repeat(300) },
        },
      });
      await port.commit_observation({ version: 1, call_id: 'call-1' });
      const observation = port.projection('run-1').observations[0]!;
      const document = JSON.parse(observation.serialized) as Record<string, unknown>;
      expect(document).toMatchObject({
        version: 1, run_id: 'run-1', turn_id: 'turn-1', call_id: 'call-1',
        command: { name: 'effects.inspect', args: '[TRUNCATED]' },
        receipt: { kind: 'succeeded', result: '[TRUNCATED]' },
        truncated: true,
      });
      expect(Buffer.byteLength(observation.serialized)).toBeLessThanOrEqual(320);
      serialized.push(observation.serialized);
      await journal.close();
    }
    expect(serialized[0]).toBe(serialized[1]);
  });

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
    const journal = await open(root, testIo(), { credentials: ['tenant_credential'] });
    const traced: unknown[] = [];
    const command = structuredClone(COMMAND) as {
      version: 1;
      command: CommandReceiptRecordV1['command'];
      envelope: CommandReceiptRecordV1['envelope'];
      declaration: CommandReceiptRecordV1['declaration'];
      sanitization: CommandReceiptRecordV1['sanitization'];
      receipt: { kind: 'succeeded'; call_id: string; result: unknown };
    };
    if (command.receipt.kind !== 'succeeded') throw new Error('expected succeeded fixture');
    command.receipt.result = {
      ...(command.receipt.result as Record<string, unknown>),
      tenant_credential: 'host-owned-secret',
    };
    await seedRun(journal);
    const port = controlledCommitter(journal, command.declaration, {
      trace: { write: (value) => { traced.push(value); } },
      credentials: ['tenant_credential'],
    });
    await port.commit_command_receipt({
      version: 1,
      command: command.command,
      envelope: command.envelope,
      receipt: command.receipt,
    });

    await port.commit_observation(request());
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
      sanitization: CommandReceiptRecordV1['sanitization'];
      receipt: { kind: 'succeeded'; call_id: string; result: unknown };
    };
    if (oversized.receipt.kind !== 'succeeded') throw new Error('expected succeeded fixture');
    oversized.receipt.result = {
      text: '你好'.repeat(300),
      profile: { private: 'oversized-private', visible: 'oversized-visible' },
    };
    const journals = [await open(rootA), await open(rootB)];
    const observations: ProjectedObservationV1[] = [];
    for (const journal of journals) {
      await seedCommand(journal, oversized);
      const port = committer(journal, { max: 320 });
      await port.commit_observation(request());
      observations.push(port.projection('run-1').observations[0]!);
    }

    expect(observations[0]).toEqual(observations[1]);
    expect(observations[0]?.truncated).toBe(true);
    expect(Buffer.byteLength(observations[0]!.serialized, 'utf8')).toBeLessThanOrEqual(320);
    expect(() => JSON.parse(observations[0]!.serialized)).not.toThrow();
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
    const prepared = await committer(replayed)
      .with_generation_projection('run-1', async (value) => value);

    expect(recovered).toEqual(expected);
    expect(prepared).toMatchObject({ version: 1, run_id: 'run-1' });
    expect(Object.isFrozen(prepared)).toBe(true);
    expect(prepared.serialized).toBe(JSON.stringify(JSON.parse(prepared.serialized)));
    expect(createHash('sha256').update(prepared.serialized).digest('hex')).toBe(prepared.sha256);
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
