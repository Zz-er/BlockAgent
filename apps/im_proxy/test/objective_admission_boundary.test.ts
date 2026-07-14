import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, test } from 'vitest';
import { ImProxyApp } from '../src/manifest.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))));

test('IM production boundary forwards only normalized Organization Node admission fields', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'blockagent-im-admission-')); roots.push(dir);
  const calls: unknown[] = [];
  const app = new ImProxyApp({ dir, objective_admission: { im_trigger: async (input) => { calls.push(input); } } });
  await app.admitObjectiveTrigger({ delivery_dedupe_key: 'im:conv-1:7', object_ref: 'opaque-task-a', source_revision: 7, delivery_binding_ref: 'im-binding-a' });
  expect(calls).toEqual([{ delivery_dedupe_key: 'im:conv-1:7', object_ref: 'opaque-task-a', source_revision: 7, delivery_binding_ref: 'im-binding-a' }]);
});
