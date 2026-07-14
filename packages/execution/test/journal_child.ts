import process from 'node:process';
import { appendFile } from 'node:fs/promises';

import type { ObjectiveAdmissionV1 } from '@block-agent/core/runtime/execution_contract.js';
import { ContextBlobStore } from '../src/blob_store.js';
import {
  JsonlExecutionJournal,
  createNodeJournalIo,
} from '../src/jsonl_journal.js';
import type { JournalIo } from '../src/jsonl_journal.js';

const [root, mode] = process.argv.slice(2);
if (root === undefined || mode === undefined) throw new Error('root and mode are required');

if (mode === 'blob-temp') {
  const store = await ContextBlobStore.open(root, {
    io: {
      mkdir: async () => undefined,
      inspectDirectory: async () => undefined,
      syncDirectoryStrict: async () => undefined,
    },
    beforePublish: async () => {
      process.send?.({ phase: 'blob-temp-synced' });
      await new Promise<void>(() => { setInterval(() => undefined, 1_000); });
    },
  });
  await store.put(Buffer.from('crash-created-temporary-blob'));
  throw new Error('blob temp barrier unexpectedly completed');
}

const admission: ObjectiveAdmissionV1 = {
  version: 1,
  delivery_dedupe_key: 'child-delivery',
  canonical_subject: { authority: 'test', object_type: 'task', object_id: 'child' },
  source_revision: 1,
  completion_contract: { version: 1, mode: 'task', requirements: [] },
};
const counters = { objective: 0, trigger: 0, event: 0 };
const createTestJournalIo = (): JournalIo => {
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
};
const options = (io?: JournalIo) => ({
  journal_id: 'journal-1',
  create_id: (kind: keyof typeof counters) => `${kind}-${++counters[kind]}`,
  io: io ?? createTestJournalIo(),
});
const holdProcess = () => new Promise<void>(() => { setInterval(() => undefined, 1_000); });

if (mode === 'race-lock') {
  process.send?.({ phase: 'ready' });
  await new Promise<void>((resolve) => {
    process.once('message', (message) => {
      if ((message as { command?: string }).command === 'start') resolve();
    });
  });
  try {
    const journal = await JsonlExecutionJournal.open(root, options());
    try {
      process.send?.({ phase: 'acquired' });
      await holdProcess();
    } finally {
      await journal.close();
    }
  } catch (error) {
    process.send?.({ phase: 'rejected', message: (error as Error).message });
    process.exit(0);
  }
}

if (mode === 'partial-tail') {
  let journal = await JsonlExecutionJournal.open(root, options());
  await journal.admit(admission);
  await journal.close();
  const base = createTestJournalIo();
  const io: JournalIo = {
    ...base,
    openFile: async (path, flags) => {
      const file = await base.openFile(path, flags);
      if (!path.endsWith('journal.jsonl')) return file;
      let first = true;
      return {
        ...file,
        write: async (buffer, offset, length, position) => {
          if (!first) return new Promise(() => undefined);
          first = false;
          const result = await file.write(buffer, offset, Math.min(17, length), position);
          process.send?.({ phase: 'partial-written' });
          return new Promise(() => undefined);
        },
      };
    },
  };
  journal = await JsonlExecutionJournal.open(root, options(io));
  await journal.admit({ ...admission, delivery_dedupe_key: 'child-delivery-2', source_revision: 2 });
  throw new Error('partial append unexpectedly completed');
}

if (mode === 'repair-before-sync' || mode === 'repair-after-sync') {
  const initial = await JsonlExecutionJournal.open(root, options());
  await initial.admit(admission);
  await initial.close();
  await appendFile(`${root}/journal.jsonl`, '{"partial":');
  const repairBase = createTestJournalIo();
  let truncated = false;
  const repairIo: JournalIo = {
    ...repairBase,
    openFile: async (path, flags) => {
      const file = await repairBase.openFile(path, flags);
      if (!path.endsWith('journal.jsonl')) return file;
      return {
        ...file,
        truncate: async (length) => {
          await file.truncate(length);
          truncated = true;
        },
        datasync: async () => {
          if (!truncated) return file.datasync();
          if (mode === 'repair-before-sync') {
            process.send?.({ phase: 'repair-truncated' });
            await holdProcess();
          }
          await file.datasync();
          process.send?.({ phase: 'repair-synced' });
          await holdProcess();
        },
      };
    },
  };
  await JsonlExecutionJournal.open(root, options(repairIo));
  throw new Error('repair barrier unexpectedly completed');
}

if (mode === 'append-before-sync') {
  const appendBase = createTestJournalIo();
  const appendIo: JournalIo = {
    ...appendBase,
    openFile: async (path, flags) => {
      const file = await appendBase.openFile(path, flags);
      if (!path.endsWith('journal.jsonl')) return file;
      return {
        ...file,
        datasync: async () => {
          process.send?.({ phase: 'full-record-written' });
          await holdProcess();
        },
      };
    },
  };
  const pending = await JsonlExecutionJournal.open(root, options(appendIo));
  await pending.admit(admission);
  throw new Error('append sync barrier unexpectedly completed');
}

const base = createTestJournalIo();
let snapshotRenamed = false;
const snapshotIo = mode === 'snapshot-before-rename' || mode === 'snapshot-before-dir-sync'
  ? {
      ...base,
      rename: async (from: string, to: string) => {
        if (mode === 'snapshot-before-rename') {
          process.send?.({ phase: 'snapshot-temp-synced' });
          await new Promise(() => undefined);
        }
        await base.rename(from, to);
        if (to.endsWith('snapshot.json')) snapshotRenamed = true;
      },
      syncDirectory: async (path: string) => {
        if (mode === 'snapshot-before-dir-sync' && snapshotRenamed) {
          process.send?.({ phase: 'snapshot-renamed' });
          await new Promise(() => undefined);
        }
        await base.syncDirectory(path);
      },
    }
  : undefined;
const journal = await JsonlExecutionJournal.open(root, options(snapshotIo));

if (mode === 'hold-lock') {
  process.send?.({ phase: 'locked' });
} else if (mode === 'append') {
  await journal.admit(admission);
  process.send?.({ phase: 'append-synced' });
} else if (mode === 'snapshot') {
  await journal.admit(admission);
  await journal.writeSnapshot();
  process.send?.({ phase: 'snapshot-durable' });
} else if (mode === 'snapshot-before-rename' || mode === 'snapshot-before-dir-sync') {
  await journal.admit(admission);
  await journal.writeSnapshot();
  throw new Error('snapshot fault barrier unexpectedly completed');
} else {
  throw new Error(`unknown mode ${mode}`);
}

await holdProcess();
