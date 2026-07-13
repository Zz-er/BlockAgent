import process from 'node:process';

import type { ObjectiveAdmissionV1 } from '@block-agent/core/runtime/execution_contract.js';
import {
  JsonlExecutionJournal,
  createNodeJournalIo,
} from '../src/jsonl_journal.js';
import type { JournalIo } from '../src/jsonl_journal.js';

const [root, mode] = process.argv.slice(2);
if (root === undefined || mode === undefined) throw new Error('root and mode are required');

const admission: ObjectiveAdmissionV1 = {
  version: 1,
  delivery_dedupe_key: 'child-delivery',
  canonical_subject: { authority: 'test', object_type: 'task', object_id: 'child' },
  source_revision: 1,
  completion_contract: { version: 1, mode: 'task', requirements: [] },
};
const counters = { objective: 0, trigger: 0, event: 0 };
const options = (io?: JournalIo) => ({
  journal_id: 'journal-1',
  create_id: (kind: keyof typeof counters) => `${kind}-${++counters[kind]}`,
  ...(io === undefined ? {} : { io }),
});

if (mode === 'partial-tail') {
  let journal = await JsonlExecutionJournal.open(root, options());
  await journal.admit(admission);
  await journal.close();
  const base = createNodeJournalIo();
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

const base = createNodeJournalIo();
const snapshotIo = mode === 'snapshot-before-rename' || mode === 'snapshot-before-dir-sync'
  ? {
      ...base,
      rename: async (from: string, to: string) => {
        if (mode === 'snapshot-before-rename') {
          process.send?.({ phase: 'snapshot-temp-synced' });
          await new Promise(() => undefined);
        }
        await base.rename(from, to);
      },
      syncDirectory: async (path: string) => {
        if (mode === 'snapshot-before-dir-sync') {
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

await new Promise<void>(() => undefined);
