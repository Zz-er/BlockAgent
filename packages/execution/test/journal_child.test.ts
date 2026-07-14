import { fork } from 'node:child_process';
import { access, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ContextBlobStore } from '../src/blob_store.js';
import {
  JsonlExecutionJournal,
  createNodeJournalIo,
} from '../src/jsonl_journal.js';
import type { JournalIo } from '../src/jsonl_journal.js';

const roots: string[] = [];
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
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function root() {
  const value = await mkdtemp(join(tmpdir(), 'blockagent-child-journal-'));
  roots.push(value);
  return value;
}

function child(rootPath: string, mode: string) {
  return fork(new URL('./journal_child.ts', import.meta.url), [rootPath, mode], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
}

async function phase(childProcess: ReturnType<typeof child>, expected: string) {
  await new Promise<void>((resolve, reject) => {
    childProcess.once('error', reject);
    childProcess.on('message', (message) => {
      if ((message as { phase?: string }).phase === expected) resolve();
    });
  });
}

async function kill(childProcess: ReturnType<typeof child>) {
  childProcess.kill('SIGKILL');
  await new Promise<void>((resolve) => childProcess.once('exit', () => resolve()));
}

async function outcome(childProcess: ReturnType<typeof child>) {
  return new Promise<'acquired' | 'rejected'>((resolve, reject) => {
    childProcess.once('error', reject);
    childProcess.on('message', (message) => {
      const value = (message as { phase?: string }).phase;
      if (value === 'acquired' || value === 'rejected') resolve(value);
    });
  });
}

describe('journal child process crash barriers', () => {
  it('enforces the live writer lock across processes and releases it after process death', async () => {
    const path = await root();
    const holder = child(path, 'hold-lock');
    await phase(holder, 'locked');
    await expect(JsonlExecutionJournal.open(path, {
      journal_id: 'journal-1',
      io: createTestJournalIo(),
    }))
      .rejects.toThrow('already has a live writer');
    await kill(holder);

    const recovered = await JsonlExecutionJournal.open(path, {
      journal_id: 'journal-1',
      io: createTestJournalIo(),
    });
    await recovered.close();
  });

  it.each([1, 2, 3])('allows exactly one of two barrier-released processes to take over a dead writer (race %s)', async () => {
    const path = await root();
    const staleOwner = child(path, 'hold-lock');
    await phase(staleOwner, 'locked');
    await kill(staleOwner);

    const first = child(path, 'race-lock');
    const second = child(path, 'race-lock');
    await Promise.all([phase(first, 'ready'), phase(second, 'ready')]);
    const firstOutcome = outcome(first);
    const secondOutcome = outcome(second);
    first.send({ command: 'start' });
    second.send({ command: 'start' });
    const results = await Promise.all([firstOutcome, secondOutcome]);

    try {
      expect(results.filter((result) => result === 'acquired')).toHaveLength(1);
      await expect(access(join(path, '.writer.lock'))).rejects.toThrow();
    } finally {
      await Promise.all([first, second].map(async (process) => {
        if (process.exitCode === null) await kill(process);
      }));
    }
  });

  it('locks two canonical directories independently and keeps SQLite lock files local', async () => {
    const firstPath = await root();
    const secondPath = await root();
    const first = await JsonlExecutionJournal.open(firstPath, {
      journal_id: 'journal-1', io: createTestJournalIo(),
    });
    const second = await JsonlExecutionJournal.open(secondPath, {
      journal_id: 'journal-2', io: createTestJournalIo(),
    });
    try {
      for (const path of [firstPath, secondPath]) {
        const lockFiles = (await readdir(path)).filter((name) => name.startsWith('.writer-lock.sqlite'));
        expect(lockFiles).toContain('.writer-lock.sqlite');
        expect(lockFiles.some((name) => name !== '.writer-lock.sqlite')).toBe(true);
        expect(lockFiles.every((name) => join(path, name).startsWith(`${path}${sep}`))).toBe(true);
      }
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  });

  it('recovers an append acknowledged after datasync when the child is killed', async () => {
    const path = await root();
    const writer = child(path, 'append');
    await phase(writer, 'append-synced');
    await kill(writer);

    const recovered = await JsonlExecutionJournal.open(path, {
      journal_id: 'journal-1',
      io: createTestJournalIo(),
    });
    expect(recovered.state.seq).toBe(1);
    await recovered.close();
  });

  it('truncates only a deterministic partial final write after the child is killed', async () => {
    const path = await root();
    const writer = child(path, 'partial-tail');
    await phase(writer, 'partial-written');
    await kill(writer);

    const recovered = await JsonlExecutionJournal.open(path, {
      journal_id: 'journal-1',
      io: createTestJournalIo(),
    });
    expect(recovered.state.seq).toBe(1);
    expect(recovered.events).toHaveLength(1);
    await recovered.close();
  });

  it.each([
    ['repair-before-sync', 'repair-truncated'],
    ['repair-after-sync', 'repair-synced'],
  ] as const)('recovers safely when killed at %s', async (mode, expectedPhase) => {
    const path = await root();
    const repairer = child(path, mode);
    await phase(repairer, expectedPhase);
    await kill(repairer);

    const recovered = await JsonlExecutionJournal.open(path, {
      journal_id: 'journal-1',
      io: createTestJournalIo(),
    });
    expect(recovered.state.seq).toBe(1);
    await recovered.close();
  });

  it('accepts either durable outcome when killed after full write but before datasync', async () => {
    const path = await root();
    const writer = child(path, 'append-before-sync');
    await phase(writer, 'full-record-written');
    await kill(writer);

    const recovered = await JsonlExecutionJournal.open(path, {
      journal_id: 'journal-1',
      io: createTestJournalIo(),
    });
    expect([0, 1]).toContain(recovered.state.seq);
    if (recovered.state.seq === 1) expect(recovered.events).toHaveLength(1);
    await recovered.close();
  });

  it('recovers a snapshot acknowledged only after rename and directory sync', async () => {
    const path = await root();
    const writer = child(path, 'snapshot');
    await phase(writer, 'snapshot-durable');
    await kill(writer);

    const recovered = await JsonlExecutionJournal.open(path, {
      journal_id: 'journal-1',
      io: createTestJournalIo(),
    });
    expect(recovered.snapshotCursor).toBe(1);
    expect(recovered.state.seq).toBe(1);
    await recovered.close();
  });

  it('falls back to verified replay when killed after temp sync but before snapshot rename', async () => {
    const path = await root();
    const writer = child(path, 'snapshot-before-rename');
    await phase(writer, 'snapshot-temp-synced');
    await kill(writer);

    const recovered = await JsonlExecutionJournal.open(path, {
      journal_id: 'journal-1',
      io: createTestJournalIo(),
    });
    expect(recovered.snapshotCursor).toBe(0);
    expect(recovered.state.seq).toBe(1);
    await recovered.close();
  });

  it('accepts a valid renamed snapshot or safely replays when killed before directory sync', async () => {
    const path = await root();
    const writer = child(path, 'snapshot-before-dir-sync');
    await phase(writer, 'snapshot-renamed');
    await kill(writer);

    const recovered = await JsonlExecutionJournal.open(path, {
      journal_id: 'journal-1',
      io: createTestJournalIo(),
    });
    expect([0, 1]).toContain(recovered.snapshotCursor);
    expect(recovered.state.seq).toBe(1);
    await recovered.close();
  });

  it('reclaims a synced unpublished blob after process death before publishing exact bytes once', async () => {
    const path = await root();
    const writer = child(path, 'blob-temp');
    await phase(writer, 'blob-temp-synced');
    await kill(writer);
    expect((await readdir(path)).some((name) => name.endsWith('.tmp'))).toBe(true);

    const recovered = await ContextBlobStore.open(path);
    expect((await readdir(path)).some((name) => name.includes('.tmp'))).toBe(false);
    const bytes = Buffer.from('crash-created-temporary-blob');
    const ref = await recovered.put(bytes);

    expect(await recovered.get(ref)).toEqual(bytes);
    expect((await readdir(path)).filter((name) => name === `${ref.sha256}.blob`)).toHaveLength(1);
  });
});
