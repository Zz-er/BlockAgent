import { fork } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { JsonlExecutionJournal } from '../src/jsonl_journal.js';

const roots: string[] = [];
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

describe('journal child process crash barriers', () => {
  it('enforces the live writer lock across processes and releases it after process death', async () => {
    const path = await root();
    const holder = child(path, 'hold-lock');
    await phase(holder, 'locked');
    await expect(JsonlExecutionJournal.open(path, { journal_id: 'journal-1' }))
      .rejects.toThrow('already has a live writer');
    await kill(holder);

    const recovered = await JsonlExecutionJournal.open(path, { journal_id: 'journal-1' });
    await recovered.close();
  });

  it('recovers an append acknowledged after datasync when the child is killed', async () => {
    const path = await root();
    const writer = child(path, 'append');
    await phase(writer, 'append-synced');
    await kill(writer);

    const recovered = await JsonlExecutionJournal.open(path, { journal_id: 'journal-1' });
    expect(recovered.state.seq).toBe(1);
    await recovered.close();
  });

  it('truncates only a deterministic partial final write after the child is killed', async () => {
    const path = await root();
    const writer = child(path, 'partial-tail');
    await phase(writer, 'partial-written');
    await kill(writer);

    const recovered = await JsonlExecutionJournal.open(path, { journal_id: 'journal-1' });
    expect(recovered.state.seq).toBe(1);
    expect(recovered.events).toHaveLength(1);
    await recovered.close();
  });

  it('recovers a snapshot acknowledged only after rename and directory sync', async () => {
    const path = await root();
    const writer = child(path, 'snapshot');
    await phase(writer, 'snapshot-durable');
    await kill(writer);

    const recovered = await JsonlExecutionJournal.open(path, { journal_id: 'journal-1' });
    expect(recovered.snapshotCursor).toBe(1);
    expect(recovered.state.seq).toBe(1);
    await recovered.close();
  });

  it('falls back to verified replay when killed after temp sync but before snapshot rename', async () => {
    const path = await root();
    const writer = child(path, 'snapshot-before-rename');
    await phase(writer, 'snapshot-temp-synced');
    await kill(writer);

    const recovered = await JsonlExecutionJournal.open(path, { journal_id: 'journal-1' });
    expect(recovered.snapshotCursor).toBe(0);
    expect(recovered.state.seq).toBe(1);
    await recovered.close();
  });

  it('accepts a valid renamed snapshot or safely replays when killed before directory sync', async () => {
    const path = await root();
    const writer = child(path, 'snapshot-before-dir-sync');
    await phase(writer, 'snapshot-renamed');
    await kill(writer);

    const recovered = await JsonlExecutionJournal.open(path, { journal_id: 'journal-1' });
    expect([0, 1]).toContain(recovered.snapshotCursor);
    expect(recovered.state.seq).toBe(1);
    await recovered.close();
  });
});
