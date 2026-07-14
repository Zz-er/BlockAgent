import { fork } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { afterEach, describe, expect, it } from 'vitest';

import { ContextBlobStore, createNodeBlobStoreIo } from '../src/blob_store.js';
import type { ContextBlobStoreOptions } from '../src/blob_store.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function root() {
  const value = await mkdtemp(join(tmpdir(), 'blockagent-blobs-'));
  roots.push(value);
  return value;
}

function store(path: string, options: Parameters<typeof ContextBlobStore.open>[1] = {}) {
  return ContextBlobStore.open(path, {
    io: {
      mkdir: async () => undefined,
      inspectDirectory: async () => undefined,
      syncDirectoryStrict: async () => undefined,
    },
    ...options,
  });
}

const forbiddenBestEffortOptions: ContextBlobStoreOptions = {
  // @ts-expect-error Production blob authority has no best-effort durability mode.
  directoryDurability: 'best-effort',
};
void forbiddenBestEffortOptions;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function child(rootPath: string, mode: string) {
  return fork(new URL('./journal_child.ts', import.meta.url), [rootPath, mode], {
    execArgv: ['--import', 'tsx', '--disable-warning=ExperimentalWarning'],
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

describe('ContextBlobStore', () => {
  it('publishes exact bytes by SHA-256 and deduplicates identical content', async () => {
    const path = await root();
    const blobStore = await store(path);
    const bytes = Buffer.from([0, 1, 2, 3, 255]);

    const first = await blobStore.put(bytes);
    const second = await blobStore.put(bytes);

    expect(second).toEqual(first);
    expect(first).toEqual({
      sha256: 'ff5d8507b6a72bee2debce2c0054798deaccdc5d8a1b945b6280ce8aa9cba52e',
      length: 5,
    });
    expect(await blobStore.get(first)).toEqual(bytes);
    expect((await readdir(path)).filter((name) => name.endsWith('.blob'))).toHaveLength(1);
  });

  it('detects both byte tampering and a false declared length', async () => {
    const path = await root();
    const blobStore = await store(path);
    const ref = await blobStore.put(Buffer.from('bounded context'));
    const blobPath = join(path, `${ref.sha256}.blob`);
    await writeFile(blobPath, Buffer.from('tampered contex'));

    await expect(blobStore.get(ref)).rejects.toThrow('hash mismatch');
    await writeFile(blobPath, Buffer.from('bounded context'));
    await expect(blobStore.get({ ...ref, length: ref.length + 1 })).rejects.toThrow('length mismatch');
  });

  it('does not expose a final blob when atomic publication fails', async () => {
    const path = await root();
    const blobStore = await store(path, {
      beforePublish: async () => { throw new Error('publication fault'); },
    });

    await expect(blobStore.put(Buffer.from('context'))).rejects.toThrow('publication fault');
    expect((await readdir(path)).some((name) => name.endsWith('.blob'))).toBe(false);
  });

  it('denies credential-bearing content before persistence without using a credential fixture', async () => {
    const path = await root();
    const blobStore = await store(path, { credentialGuard: () => false });
    const harmlessMarker = Buffer.from('synthetic-sensitive-marker');

    await expect(blobStore.put(harmlessMarker)).rejects.toThrow('credential policy');
    expect(await readdir(path)).toEqual([]);
  });

  it('never returns mutable storage aliases', async () => {
    const path = await root();
    const blobStore = await store(path);
    const source = Buffer.from('original');
    const ref = await blobStore.put(source);
    source.fill(0);

    expect((await readFile(join(path, `${ref.sha256}.blob`))).toString()).toBe('original');
  });

  it.each(['password', 'api_key', 'authorization'])(
    'rejects structured %s fields with the mandatory built-in denylist',
    async (field) => {
      const path = await root();
      const blobStore = await store(path);
      const bytes = Buffer.from(JSON.stringify({ [field]: 'synthetic-sensitive-value' }));

      await expect(blobStore.put(bytes)).rejects.toThrow('credential policy');
      expect((await readdir(path)).some((name) => name.endsWith('.blob'))).toBe(false);
    },
  );

  it('does not let a permissive custom guard bypass the mandatory denylist', async () => {
    const path = await root();
    const blobStore = await store(path, { credentialGuard: () => true });
    const bytes = Buffer.from(JSON.stringify({ password: 'synthetic-sensitive-value' }));

    await expect(blobStore.put(bytes)).rejects.toThrow('credential policy');
  });

  it('uses strict parent-directory durability on every supported platform', async () => {
    const path = await root();
    const strictStore = await ContextBlobStore.open(path);
    const publication = strictStore.put(Buffer.from('strict-publication'));

    await expect(publication).resolves.toMatchObject({ length: 18 });
  });

  it('verifies and parent-flushes the exact directory before opening the store', async () => {
    const durabilityRoot = await root();
    const runtime = join(durabilityRoot, 'runtime');
    const directory = join(runtime, 'contexts');
    const base = createNodeBlobStoreIo();
    const phases: string[] = [];

    await ContextBlobStore.open(directory, { io: {
      mkdir: async (path) => {
        if (path === runtime) phases.push('mkdir-runtime');
        if (path === directory) phases.push('mkdir-contexts');
        await base.mkdir(path);
      },
      inspectDirectory: async (path) => {
        if (path === runtime) phases.push('inspect-runtime');
        if (path === directory) phases.push('inspect-contexts');
        await base.inspectDirectory(path);
      },
      syncDirectoryStrict: async (path) => {
        if (path === durabilityRoot) phases.push('sync-root');
        if (path === runtime) phases.push('sync-runtime');
        await base.syncDirectoryStrict(path);
      },
    }, durability_root: durabilityRoot });

    expect(phases).toEqual([
      'mkdir-runtime', 'inspect-runtime', 'sync-root',
      'mkdir-contexts', 'inspect-contexts', 'sync-runtime',
    ]);
  });

  it('uses the native Windows parent-directory flush adapter when selected', async () => {
    const flushed: string[] = [];
    const io = createNodeBlobStoreIo({
      platform: 'win32',
      sync_windows_directory: async (directory) => { flushed.push(directory); },
    });

    await io.syncDirectoryStrict('C:/durable-parent');

    expect(flushed).toEqual(['C:/durable-parent']);
  });

  it('fails closed when the Windows parent-directory flush cannot be verified', async () => {
    const io = createNodeBlobStoreIo({
      platform: 'win32',
      sync_windows_directory: async () => { throw new Error('FlushFileBuffers failed'); },
    });

    await expect(io.syncDirectoryStrict('C:/durable-parent')).rejects.toThrow('FlushFileBuffers failed');
  });

  it('reclaims a crash-created temp and lease before accepting new work', async () => {
    const path = await root();
    const writer = child(path, 'blob-temp');
    await phase(writer, 'blob-temp-synced');
    await kill(writer);
    expect((await readdir(path)).some((name) => name.includes('.tmp'))).toBe(true);

    await store(path);

    expect((await readdir(path)).some((name) => name.includes('.tmp'))).toBe(false);
    expect((await readdir(path)).some((name) => name.includes('.lease.sqlite'))).toBe(false);
  });

  it('cleanup skips an actively leased temp while a concurrent put publishes it', async () => {
    const path = await root();
    const reachedPublish = deferred();
    const allowPublish = deferred();
    const first = await store(path, {
      beforePublish: async () => {
        reachedPublish.resolve();
        await allowPublish.promise;
      },
    });
    const publication = first.put(Buffer.from('concurrent-publication'));
    await reachedPublish.promise;
    const activeNames = await readdir(path);
    await store(path);
    const tempSurvivedCleanup = (await readdir(path)).some((name) => name.endsWith('.tmp'));
    allowPublish.resolve();
    const ref = await publication;

    expect(activeNames.some((name) => name.endsWith('.lease.sqlite'))).toBe(true);
    expect(tempSurvivedCleanup).toBe(true);
    const reader = await store(path);
    expect((await reader.get(ref)).toString()).toBe('concurrent-publication');
    expect((await readdir(path)).some((name) => name.endsWith('.tmp'))).toBe(false);
  });
});
