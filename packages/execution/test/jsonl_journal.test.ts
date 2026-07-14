import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { afterEach, describe, expect, it } from 'vitest';

import type { ObjectiveAdmissionV1 } from '@block-agent/core/runtime/execution_contract.js';
import * as journalApi from '../src/jsonl_journal.js';
import {
  JsonlExecutionJournal,
  canonicalJournalJson,
  createNodeJournalIo,
  hashJournalRecord,
} from '../src/jsonl_journal.js';
import type { JournalIo } from '../src/jsonl_journal.js';
import { EXECUTION_FORMAT_VERSION } from '../src/model.js';

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('node journal directory durability adapter', () => {
  it('uses the native Windows parent-directory flush adapter and propagates its failure', async () => {
    const flushed: string[] = [];
    const io = createNodeJournalIo({
      platform: 'win32',
      sync_windows_directory: async (directory) => { flushed.push(directory); },
    });
    await io.syncDirectory('C:/durable-parent');
    expect(flushed).toEqual(['C:/durable-parent']);

    const failing = createNodeJournalIo({
      platform: 'win32',
      sync_windows_directory: async () => { throw new Error('FlushFileBuffers failed'); },
    });
    await expect(failing.syncDirectory('C:/durable-parent')).rejects.toThrow('FlushFileBuffers failed');
  });

  it('rejects a real directory link and non-directory entry', async () => {
    const root = await tempRoot();
    const directory = join(root, 'directory');
    const directoryLink = join(root, 'directory-link');
    const file = join(root, 'file');
    await mkdir(directory);
    await symlink(directory, directoryLink, process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(file, 'not a directory');
    const io = createNodeJournalIo();

    await expect(io.inspectDirectory(directoryLink)).rejects.toThrow('symbolic link');
    await expect(io.inspectDirectory(file)).rejects.toThrow('not a directory');
  });
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'blockagent-journal-'));
  roots.push(root);
  return root;
}

const ADMISSION: ObjectiveAdmissionV1 = {
  version: 1,
  delivery_dedupe_key: 'delivery-1',
  canonical_subject: {
    authority: 'organization-node',
    organization_id: 'org-1',
    object_type: 'task',
    object_id: 'task-1',
  },
  source_revision: 1,
  completion_contract: { version: 1, mode: 'task', requirements: [] },
};

function ids() {
  const counters = { objective: 0, trigger: 0, event: 0 };
  return (kind: keyof typeof counters) => `${kind}-${++counters[kind]}`;
}

async function open(root: string, overrides: Partial<Parameters<typeof JsonlExecutionJournal.open>[1]> = {}) {
  return JsonlExecutionJournal.open(root, {
    journal_id: 'journal-1',
    create_id: ids(),
    io: createTestJournalIo(),
    ...overrides,
  });
}

function createTestJournalIo(): JournalIo {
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
  };
}

function wrappedIo(overrides: Partial<JournalIo>): JournalIo {
  return { ...createTestJournalIo(), ...overrides };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function snapshotHash(snapshot: Record<string, unknown>): string {
  const authority = {
    format_version: snapshot.format_version,
    journal_id: snapshot.journal_id,
    cursor: snapshot.cursor,
    cursor_hash: snapshot.cursor_hash,
    state: snapshot.state,
  };
  return createHash('sha256').update(canonicalJournalJson(authority)).digest('hex');
}

describe('JsonlExecutionJournal append and replay', () => {
  it('replays authenticated 4e40afb 1.7 cancellation bytes and still rejects a tampered fixture', async () => {
    const root = await tempRoot();
    const current = await open(root);
    await current.admit(ADMISSION);
    await current.admit({
      ...ADMISSION,
      delivery_dedupe_key: 'delivery-cancel',
      source_revision: 2,
      termination_intent: 'cancel',
    });
    await current.close();

    const journalPath = join(root, 'journal.jsonl');
    const historical = (await readFile(journalPath, 'utf8')).trimEnd().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const record of historical) record.format_version = { major: 1, minor: 7 };
    delete ((historical[1]!.payload as { trigger: Record<string, unknown> }).trigger.termination_intent);
    let previousHash: string | null = null;
    for (const record of historical) {
      record.previous_hash = previousHash;
      record.hash = hashJournalRecord(record);
      previousHash = record.hash as string;
    }
    await writeFile(journalPath, `${historical.map(canonicalJournalJson).join('\n')}\n`);

    const replayed = await open(root);
    expect(replayed.state.triggers['trigger-2']!.termination_intent).toBe('cancel');
    await replayed.close();

    const tampered = structuredClone(historical) as Record<string, unknown>[];
    ((tampered[1]!.payload as { trigger: Record<string, unknown> }).trigger.source_revision) = 99;
    await writeFile(journalPath, `${tampered.map(canonicalJournalJson).join('\n')}\n`);
    await expect(open(root)).rejects.toThrow('hash mismatch');
  });

  it('syncs the journal directory before a newly opened authority is returned', async () => {
    const root = await tempRoot();
    const runtime = join(root, 'runtime');
    const directory = join(runtime, 'instance');
    const base = createTestJournalIo();
    const phases: string[] = [];
    const io = wrappedIo({
      mkdir: async (path) => {
        if (path === runtime) phases.push('mkdir-runtime');
        if (path === directory) phases.push('mkdir-instance');
        await base.mkdir(path);
      },
      inspectDirectory: async (path) => {
        if (path === runtime) phases.push('inspect-runtime');
        if (path === directory) phases.push('inspect-instance');
        await base.inspectDirectory(path);
      },
      openFile: async (path, flags) => {
        if (path === join(directory, 'journal.jsonl') && flags === 'w+') phases.push('create-journal');
        return base.openFile(path, flags);
      },
      syncDirectory: async (path) => {
        if (path === root) phases.push('sync-root');
        if (path === runtime) phases.push('sync-runtime');
        if (path === directory) phases.push('sync-instance');
        await base.syncDirectory(path);
      },
    });

    const journal = await open(directory, { io, durability_root: root });

    expect(phases).toEqual([
      'mkdir-runtime', 'inspect-runtime', 'sync-root',
      'mkdir-instance', 'inspect-instance', 'sync-runtime',
      'create-journal', 'sync-instance',
    ]);
    await journal.close();
  });

  it('verifies strict Node directory sync through the native Windows adapter', async () => {
    const root = await tempRoot();
    const strict = createNodeJournalIo();

    await expect(strict.syncDirectory(root)).resolves.toBeUndefined();
  });

  it('does not export a best-effort authority IO implementation', () => {
    expect(journalApi).not.toHaveProperty('createBestEffortJournalIo');
  });

  it('rejects an invalid candidate with the reducer before writing any bytes', async () => {
    const root = await tempRoot();
    const base = createTestJournalIo();
    let writes = 0;
    const io = wrappedIo({
      openFile: async (path, flags) => {
        const file = await base.openFile(path, flags);
        return path.endsWith('journal.jsonl')
          ? { ...file, write: async (...args) => { writes += 1; return file.write(...args); } }
          : file;
      },
    });
    const journal = await open(root, { io });

    await expect(journal.append({
      format_version: EXECUTION_FORMAT_VERSION,
      journal_id: 'journal-1',
      seq: 2,
      event_id: 'event-invalid',
      aggregate_id: 'objective-invalid',
      causation_id: 'cause-invalid',
      payload: { type: 'trigger.accepted' } as never,
      previous_hash: null,
    })).rejects.toThrow('does not follow cursor');

    expect(writes).toBe(0);
    expect(journal.state.seq).toBe(0);
    await journal.close();
  });

  it('writes the whole canonical record, datasyncs, and only then publishes state', async () => {
    const root = await tempRoot();
    const base = createNodeJournalIo();
    const phases: string[] = [];
    let journal!: JsonlExecutionJournal;
    const io = wrappedIo({
      openFile: async (path, flags) => {
        const file = await base.openFile(path, flags);
        if (!path.endsWith('journal.jsonl')) return file;
        return {
          ...file,
          write: async (...args) => {
            phases.push(`write:${journal.state.seq}`);
            const [buffer, offset, length, position] = args;
            return file.write(buffer, offset, Math.min(length, 7), position);
          },
          datasync: async () => {
            phases.push(`datasync:${journal.state.seq}`);
            await file.datasync();
          },
        };
      },
    });
    journal = await open(root, { io });

    await journal.admit(ADMISSION);

    expect(phases.filter((phase) => phase.startsWith('write:')).length).toBeGreaterThan(1);
    expect(phases.every((phase) => phase.endsWith(':0'))).toBe(true);
    expect(journal.state.seq).toBe(1);
    const bytes = await readFile(join(root, 'journal.jsonl'), 'utf8');
    expect(bytes.endsWith('\n')).toBe(true);
    const record = JSON.parse(bytes.trim()) as Record<string, unknown>;
    expect(Object.keys(record)).toEqual([
      'aggregate_id', 'causation_id', 'event_id', 'format_version', 'hash',
      'journal_id', 'payload', 'previous_hash', 'seq',
    ]);
    expect(record.hash).toBe(hashJournalRecord(record));
    await journal.close();
  });

  it('keeps the lock and file live until an in-flight append settles before close', async () => {
    const root = await tempRoot();
    const base = createNodeJournalIo();
    const syncStarted = deferred();
    const allowSync = deferred();
    const io = wrappedIo({
      openFile: async (path, flags) => {
        const file = await base.openFile(path, flags);
        return path.endsWith('journal.jsonl') ? {
          ...file,
          datasync: async () => {
            syncStarted.resolve();
            await allowSync.promise;
            await file.datasync();
          },
        } : file;
      },
    });
    const journal = await open(root, { io });
    const append = journal.admit(ADMISSION);
    await syncStarted.promise;
    let closed = false;
    const closing = journal.close().then(() => { closed = true; });

    await Promise.resolve();
    const closedBeforeRelease = closed;
    let contenderError: unknown;
    try {
      const contender = await open(root);
      await contender.close();
    } catch (error) {
      contenderError = error;
    }
    allowSync.resolve();
    const [appendResult] = await Promise.allSettled([append, closing]);

    expect(closedBeforeRelease).toBe(false);
    expect(contenderError).toBeInstanceOf(Error);
    expect((contenderError as Error).message).toContain('already has a live writer');
    expect(appendResult.status).toBe('fulfilled');
    if (appendResult.status === 'fulfilled') {
      const replayed = await open(root);
      expect(replayed.state.seq).toBe(1);
      await replayed.close();
    }
  });

  it('poisons after zero-progress write and retains the live lock until close', async () => {
    const root = await tempRoot();
    const base = createNodeJournalIo();
    const io = wrappedIo({
      openFile: async (path, flags) => {
        const file = await base.openFile(path, flags);
        return path.endsWith('journal.jsonl')
          ? { ...file, write: async () => ({ bytesWritten: 0 }) }
          : file;
      },
    });
    const journal = await open(root, { io });

    await expect(journal.admit(ADMISSION)).rejects.toThrow('zero progress');
    expect(() => journal.state).toThrow('poisoned');
    await expect(journal.admit(ADMISSION)).rejects.toThrow('poisoned');
    await expect(open(root)).rejects.toThrow('already has a live writer');
    await journal.close();
    const recovered = await open(root);
    expect(recovered.state.seq).toBe(0);
    await recovered.close();
  });

  it('poisons without publishing on datasync failure', async () => {
    const root = await tempRoot();
    const base = createNodeJournalIo();
    let fail = true;
    const io = wrappedIo({
      openFile: async (path, flags) => {
        const file = await base.openFile(path, flags);
        return path.endsWith('journal.jsonl')
          ? { ...file, datasync: async () => { if (fail) { fail = false; throw new Error('sync fault'); } await file.datasync(); } }
          : file;
      },
    });
    const journal = await open(root, { io });

    await expect(journal.admit(ADMISSION)).rejects.toThrow('sync fault');
    expect(() => journal.events).toThrow('poisoned');
    await journal.close();

    const recovered = await open(root);
    expect(recovered.state.seq).toBe(1);
    await recovered.close();
  });

  it('reopens by verifying the SHA-256 chain and rejects an incompatible journal ID', async () => {
    const root = await tempRoot();
    const first = await open(root);
    await first.admit(ADMISSION);
    await first.admit({ ...ADMISSION, delivery_dedupe_key: 'delivery-2', source_revision: 2 });
    const expected = first.state;
    await first.close();

    const replayed = await open(root);
    expect(replayed.state).toEqual(expected);
    expect(replayed.events[1]?.previous_hash).toBe(replayed.events[0]?.hash);
    await replayed.close();
    await expect(open(root, { journal_id: 'journal-other' })).rejects.toThrow('journal ID');
  });

  it('verifies the raw minor-version hash before invoking the upcaster', async () => {
    const root = await tempRoot();
    const first = await open(root);
    await first.admit(ADMISSION);
    await first.close();
    const path = join(root, 'journal.jsonl');
    const record = JSON.parse((await readFile(path, 'utf8')).trim()) as Record<string, unknown>;
    record.format_version = { major: 1, minor: 0 };
    await writeFile(path, `${canonicalJournalJson(record)}\n`);

    await expect(open(root)).rejects.toThrow('hash mismatch');
  });

  it('reopens and upcasts a real hash-valid format 1.1 JSONL record', async () => {
    const root = await tempRoot();
    const first = await open(root);
    await first.admit(ADMISSION);
    await first.close();
    const path = join(root, 'journal.jsonl');
    const record = JSON.parse((await readFile(path, 'utf8')).trim()) as Record<string, unknown>;
    record.format_version = { major: 1, minor: 1 };
    record.hash = hashJournalRecord(record);
    await writeFile(path, `${canonicalJournalJson(record)}\n`);

    const replayed = await open(root);

    expect(replayed.events).toHaveLength(1);
    expect(replayed.events[0]?.format_version).toEqual(EXECUTION_FORMAT_VERSION);
    expect(replayed.state.seq).toBe(1);
    await replayed.close();
  });

  it('fails closed on unknown serialized fields and corruption in a newline-terminated record', async () => {
    const root = await tempRoot();
    const first = await open(root);
    await first.admit(ADMISSION);
    await first.close();
    const path = join(root, 'journal.jsonl');
    const record = JSON.parse((await readFile(path, 'utf8')).trim()) as Record<string, unknown>;
    record.injected = true;
    await writeFile(path, `${JSON.stringify(record)}\n`);

    await expect(open(root)).rejects.toThrow('unknown key');
  });

  it('rejects a noncanonical on-disk encoding even when its authority hash is valid', async () => {
    const root = await tempRoot();
    const first = await open(root);
    await first.admit(ADMISSION);
    await first.close();
    const path = join(root, 'journal.jsonl');
    const record = JSON.parse((await readFile(path, 'utf8')).trim()) as Record<string, unknown>;
    const noncanonical = {
      format_version: record.format_version,
      journal_id: record.journal_id,
      seq: record.seq,
      event_id: record.event_id,
      aggregate_id: record.aggregate_id,
      causation_id: record.causation_id,
      payload: record.payload,
      previous_hash: record.previous_hash,
      hash: record.hash,
    };
    await writeFile(path, `${JSON.stringify(noncanonical)}\n`);

    await expect(open(root)).rejects.toThrow('not canonical JSON');
  });

  it('rejects an unknown major even when its raw record hash is valid', async () => {
    const root = await tempRoot();
    const first = await open(root);
    await first.admit(ADMISSION);
    await first.close();
    const path = join(root, 'journal.jsonl');
    const record = JSON.parse((await readFile(path, 'utf8')).trim()) as Record<string, unknown>;
    record.format_version = { major: 2, minor: 0 };
    record.hash = hashJournalRecord(record);
    await writeFile(path, `${canonicalJournalJson(record)}\n`);

    await expect(open(root)).rejects.toThrow('unsupported execution event format');
  });

  it('rejects duplicate event invariants after raw hash verification', async () => {
    const root = await tempRoot();
    const first = await open(root);
    await first.admit(ADMISSION);
    await first.admit({ ...ADMISSION, delivery_dedupe_key: 'delivery-2', source_revision: 2 });
    await first.close();
    const path = join(root, 'journal.jsonl');
    const records = (await readFile(path, 'utf8')).trim().split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    records[1]!.event_id = records[0]!.event_id;
    records[1]!.hash = hashJournalRecord(records[1]!);
    await writeFile(path, `${records.map(canonicalJournalJson).join('\n')}\n`);

    await expect(open(root)).rejects.toThrow('already exists');
  });

  it('never truncates corruption before a later complete record', async () => {
    const root = await tempRoot();
    const first = await open(root);
    await first.admit(ADMISSION);
    await first.admit({ ...ADMISSION, delivery_dedupe_key: 'delivery-2', source_revision: 2 });
    await first.close();
    const path = join(root, 'journal.jsonl');
    const records = (await readFile(path, 'utf8')).trim().split('\n');
    records[0] = records[0]!.replace('organization-node', 'tampered-authority');
    await writeFile(path, `${records.join('\n')}\n`);

    await expect(open(root)).rejects.toThrow('line 1 hash mismatch');
  });

  it('truncates only a final record without a terminating newline', async () => {
    const root = await tempRoot();
    const first = await open(root);
    await first.admit(ADMISSION);
    await first.close();
    const path = join(root, 'journal.jsonl');
    await writeFile(path, `${await readFile(path, 'utf8')}{"partial":`);

    const replayed = await open(root);
    expect(replayed.state.seq).toBe(1);
    await replayed.close();
    expect((await readFile(path, 'utf8')).endsWith('\n')).toBe(true);
  });

  it('datasyncs a torn-tail truncation before publishing repaired authority', async () => {
    const root = await tempRoot();
    const first = await open(root);
    await first.admit(ADMISSION);
    await first.close();
    const path = join(root, 'journal.jsonl');
    await writeFile(path, `${await readFile(path, 'utf8')}{"partial":`);
    const base = createTestJournalIo();
    const phases: string[] = [];
    let repaired = false;
    const io = wrappedIo({
      openFile: async (filePath, flags) => {
        const file = await base.openFile(filePath, flags);
        if (!filePath.endsWith('journal.jsonl')) return file;
        return {
          ...file,
          truncate: async (length) => {
            phases.push('truncate');
            repaired = true;
            await file.truncate(length);
          },
          datasync: async () => {
            if (repaired) phases.push('datasync');
            await file.datasync();
          },
        };
      },
    });

    const repairedJournal = await open(root, { io });

    expect(phases).toEqual(['truncate', 'datasync']);
    expect(repairedJournal.state.seq).toBe(1);
    await repairedJournal.close();
  });
});

describe('JsonlExecutionJournal snapshots', () => {
  it('fails startup when reading an existing snapshot returns an IO error', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await journal.admit(ADMISSION);
    await journal.writeSnapshot();
    await journal.close();
    const base = createTestJournalIo();
    const io = wrappedIo({
      readFile: async (path) => {
        if (path.endsWith('snapshot.json')) {
          const error = new Error('snapshot device fault') as NodeJS.ErrnoException;
          error.code = 'EIO';
          throw error;
        }
        return base.readFile(path);
      },
    });

    await expect(open(root, { io })).rejects.toThrow('snapshot device fault');
  });

  it('uses a semantically validated snapshot as a consistency checkpoint', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await journal.admit(ADMISSION);
    await journal.writeSnapshot();
    await journal.admit({ ...ADMISSION, delivery_dedupe_key: 'delivery-2', source_revision: 2 });
    await journal.close();

    const replayed = await open(root);

    expect(replayed.snapshotCursor).toBe(1);
    expect(replayed).not.toHaveProperty('replayedEventCount');
    expect(replayed.state.seq).toBe(2);
    await replayed.close();
  });

  it('falls back when a recomputed snapshot hash covers impossible reducer state', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await journal.admit(ADMISSION);
    await journal.writeSnapshot();
    await journal.close();
    const path = join(root, 'snapshot.json');
    const snapshot = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    const state = snapshot.state as Record<string, unknown>;
    state.objectives = {};
    snapshot.snapshot_hash = snapshotHash(snapshot);
    await writeFile(path, canonicalJournalJson(snapshot));

    const replayed = await open(root);

    expect(replayed.snapshotCursor).toBe(0);
    expect(Object.keys(replayed.state.objectives)).toEqual(['objective-1']);
    await replayed.close();
  });

  it('falls back when snapshot bytes are not canonical JSON', async () => {
    const root = await tempRoot();
    const journal = await open(root);
    await journal.admit(ADMISSION);
    await journal.writeSnapshot();
    await journal.close();
    const path = join(root, 'snapshot.json');
    const snapshot = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
    const reordered = {
      state: snapshot.state,
      cursor: snapshot.cursor,
      journal_id: snapshot.journal_id,
      format_version: snapshot.format_version,
      cursor_hash: snapshot.cursor_hash,
      snapshot_hash: snapshot.snapshot_hash,
    };
    await writeFile(path, JSON.stringify(reordered));

    const replayed = await open(root);

    expect(replayed.snapshotCursor).toBe(0);
    await replayed.close();
  });

  it('publishes temp full-write, file sync, rename, then parent-directory sync', async () => {
    const root = await tempRoot();
    const base = createTestJournalIo();
    const phases: string[] = [];
    const io = wrappedIo({
      openFile: async (path, flags) => {
        const file = await base.openFile(path, flags);
        if (path.endsWith('snapshot.json.tmp')) return {
          ...file,
          write: async (...args) => { phases.push('write'); return file.write(...args); },
          sync: async () => { phases.push('file-sync'); await file.sync(); },
        };
        return file;
      },
      rename: async (from, to) => { phases.push('rename'); await base.rename(from, to); },
      syncDirectory: async (path) => { phases.push('dir-sync'); await base.syncDirectory(path); },
    });
    const journal = await open(root, { io });
    await journal.admit(ADMISSION);

    await journal.writeSnapshot();

    expect(phases.slice(-4)).toEqual(['write', 'file-sync', 'rename', 'dir-sync']);
    await journal.close();
  });

  it('retains the writer lock until an in-flight snapshot finishes during close', async () => {
    const root = await tempRoot();
    const base = createNodeJournalIo();
    const snapshotSyncStarted = deferred();
    const allowSnapshotSync = deferred();
    const io = wrappedIo({
      openFile: async (path, flags) => {
        const file = await base.openFile(path, flags);
        return path.endsWith('snapshot.json.tmp') ? {
          ...file,
          sync: async () => {
            snapshotSyncStarted.resolve();
            await allowSnapshotSync.promise;
            await file.sync();
          },
        } : file;
      },
    });
    const journal = await open(root, { io });
    await journal.admit(ADMISSION);
    const snapshot = journal.writeSnapshot();
    await snapshotSyncStarted.promise;
    let closed = false;
    const closing = journal.close().then(() => { closed = true; });

    await Promise.resolve();
    const closedBeforeRelease = closed;
    let contenderError: unknown;
    try {
      const contender = await open(root);
      await contender.close();
    } catch (error) {
      contenderError = error;
    }
    allowSnapshotSync.resolve();
    const [snapshotResult] = await Promise.allSettled([snapshot, closing]);

    expect(closedBeforeRelease).toBe(false);
    expect(contenderError).toBeInstanceOf(Error);
    expect((contenderError as Error).message).toContain('already has a live writer');
    expect(snapshotResult.status).toBe('fulfilled');
  });

  it.each(['write', 'sync', 'rename', 'dir-sync'] as const)(
    'does not claim snapshot durability when %s fails',
    async (phase) => {
      const root = await tempRoot();
      const base = createTestJournalIo();
      let snapshotStarted = false;
      const io = wrappedIo({
        openFile: async (path, flags) => {
          const file = await base.openFile(path, flags);
          if (!path.endsWith('snapshot.json.tmp')) return file;
          return {
            ...file,
            write: phase === 'write' ? async () => { throw new Error('snapshot write fault'); } : file.write,
            sync: phase === 'sync' ? async () => { throw new Error('snapshot sync fault'); } : file.sync,
          };
        },
        rename: phase === 'rename' ? async () => { throw new Error('snapshot rename fault'); } : base.rename,
        syncDirectory: async (path) => {
          if (phase === 'dir-sync' && snapshotStarted && path === root) {
            throw new Error('snapshot dir fault');
          }
          await base.syncDirectory(path);
        },
      });
      const journal = await open(root, { io });
      await journal.admit(ADMISSION);
      snapshotStarted = true;

      await expect(journal.writeSnapshot()).rejects.toThrow('fault');
      await journal.close();
      const replayed = await open(root);
      expect(replayed.state.seq).toBe(1);
      await replayed.close();
    },
  );

  it.each([
    ['journal ID', (snapshot: Record<string, unknown>) => { snapshot.journal_id = 'journal-other'; }],
    ['cursor', (snapshot: Record<string, unknown>) => { snapshot.cursor = 2; }],
    ['cursor hash', (snapshot: Record<string, unknown>) => { snapshot.cursor_hash = 'wrong'; }],
  ] as const)('ignores snapshot %s corruption and performs full verified replay', async (_name, mutate) => {
    const root = await tempRoot();
    const journal = await open(root);
    await journal.admit(ADMISSION);
    await journal.writeSnapshot();
    await journal.close();
    const snapshotPath = join(root, 'snapshot.json');
    const snapshot = JSON.parse(await readFile(snapshotPath, 'utf8')) as Record<string, unknown>;
    mutate(snapshot);
    await writeFile(snapshotPath, JSON.stringify(snapshot));

    const replayed = await open(root);
    expect(replayed.state.seq).toBe(1);
    expect(replayed.snapshotCursor).toBe(0);
    await replayed.close();
  });
});
