import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ContextBlobStore } from '../src/blob_store.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function root() {
  const value = await mkdtemp(join(tmpdir(), 'blockagent-blobs-'));
  roots.push(value);
  return value;
}

describe('ContextBlobStore', () => {
  it('publishes exact bytes by SHA-256 and deduplicates identical content', async () => {
    const path = await root();
    const store = await ContextBlobStore.open(path);
    const bytes = Buffer.from([0, 1, 2, 3, 255]);

    const first = await store.put(bytes);
    const second = await store.put(bytes);

    expect(second).toEqual(first);
    expect(first).toEqual({
      sha256: 'ff5d8507b6a72bee2debce2c0054798deaccdc5d8a1b945b6280ce8aa9cba52e',
      length: 5,
    });
    expect(await store.get(first)).toEqual(bytes);
    expect((await readdir(path)).filter((name) => name.endsWith('.blob'))).toHaveLength(1);
  });

  it('detects both byte tampering and a false declared length', async () => {
    const path = await root();
    const store = await ContextBlobStore.open(path);
    const ref = await store.put(Buffer.from('bounded context'));
    const blobPath = join(path, `${ref.sha256}.blob`);
    await writeFile(blobPath, Buffer.from('tampered contex'));

    await expect(store.get(ref)).rejects.toThrow('hash mismatch');
    await writeFile(blobPath, Buffer.from('bounded context'));
    await expect(store.get({ ...ref, length: ref.length + 1 })).rejects.toThrow('length mismatch');
  });

  it('does not expose a final blob when atomic publication fails', async () => {
    const path = await root();
    const store = await ContextBlobStore.open(path, {
      beforePublish: async () => { throw new Error('publication fault'); },
    });

    await expect(store.put(Buffer.from('context'))).rejects.toThrow('publication fault');
    expect((await readdir(path)).some((name) => name.endsWith('.blob'))).toBe(false);
  });

  it('denies credential-bearing content before persistence without using a credential fixture', async () => {
    const path = await root();
    const store = await ContextBlobStore.open(path, { credentialGuard: () => false });
    const harmlessMarker = Buffer.from('synthetic-sensitive-marker');

    await expect(store.put(harmlessMarker)).rejects.toThrow('credential policy');
    expect(await readdir(path)).toEqual([]);
  });

  it('never returns mutable storage aliases', async () => {
    const path = await root();
    const store = await ContextBlobStore.open(path);
    const source = Buffer.from('original');
    const ref = await store.put(source);
    source.fill(0);

    expect((await readFile(join(path, `${ref.sha256}.blob`))).toString()).toBe('original');
  });
});
