import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  unlink,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

import { directorySyncFor, type NodeDirectoryDurabilityOptions } from './windows_durability.js';
import { ensureDurableDirectory, inspectNodeDirectory } from './durable_directory.js';

export interface ContextBlobRef {
  sha256: string;
  length: number;
}

export interface ContextBlobStoreOptions {
  durability_root?: string;
  credentialGuard?: (bytes: Uint8Array) => boolean;
  beforePublish?: (temporaryPath: string, finalPath: string) => Promise<void>;
  io?: BlobStoreIo;
}

export interface BlobStoreIo {
  mkdir(path: string): Promise<void>;
  inspectDirectory(path: string): Promise<void>;
  syncDirectoryStrict(path: string): Promise<void>;
}

export class ContextBlobStore {
  readonly #directory: string;
  readonly #credentialGuard: ((bytes: Uint8Array) => boolean) | undefined;
  readonly #beforePublish:
    ((temporaryPath: string, finalPath: string) => Promise<void>) | undefined;
  readonly #io: BlobStoreIo;

  private constructor(directory: string, options: ContextBlobStoreOptions) {
    this.#directory = directory;
    this.#credentialGuard = options.credentialGuard;
    this.#beforePublish = options.beforePublish;
    this.#io = options.io ?? createNodeBlobStoreIo();
  }

  static async open(
    directoryInput: string,
    options: ContextBlobStoreOptions = {},
  ): Promise<ContextBlobStore> {
    const directory = resolve(directoryInput);
    const io = options.io ?? createNodeBlobStoreIo();
    await ensureDurableDirectory(options.durability_root ?? dirname(directory), directory, {
      mkdir: io.mkdir,
      inspectDirectory: io.inspectDirectory,
      syncDirectory: io.syncDirectoryStrict,
    });
    const store = new ContextBlobStore(await realpath(directory), options);
    await store.cleanupTemporaryFiles();
    return store;
  }

  async put(input: Uint8Array): Promise<ContextBlobRef> {
    const bytes = Buffer.from(input);
    if (!builtInCredentialGuard(bytes) || this.#credentialGuard?.(bytes) === false) {
      throw new Error('context blob rejected by credential policy');
    }
    const ref = { sha256: digest(bytes), length: bytes.byteLength };
    const finalPath = this.pathFor(ref.sha256);
    try {
      await this.verifyAtPath(finalPath, ref);
      await this.syncDirectory();
      return ref;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const temporaryPath = join(this.#directory, `.${ref.sha256}.${randomUUID()}.tmp`);
    const leasePath = `${temporaryPath}.lease.sqlite`;
    const lease = acquireSqliteLease(leasePath);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(temporaryPath, 'wx');
      let offset = 0;
      while (offset < bytes.byteLength) {
        const { bytesWritten } = await handle.write(
          bytes,
          offset,
          bytes.byteLength - offset,
          offset,
        );
        if (bytesWritten === 0) throw new Error('context blob write made zero progress');
        offset += bytesWritten;
      }
      await handle.sync();
      await handle.close();
      handle = undefined;
      await this.#beforePublish?.(temporaryPath, finalPath);
      try {
        await link(temporaryPath, finalPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      await unlink(temporaryPath);
      await this.syncDirectory();
      await this.verifyAtPath(finalPath, ref);
      return ref;
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await unlink(temporaryPath).catch(() => undefined);
      throw error;
    } finally {
      lease.release();
      await removeLeaseFiles(leasePath);
    }
  }

  async get(ref: ContextBlobRef): Promise<Buffer> {
    assertRef(ref);
    return this.verifyAtPath(this.pathFor(ref.sha256), ref);
  }

  private pathFor(hash: string): string {
    return join(this.#directory, `${hash}.blob`);
  }

  private async verifyAtPath(path: string, ref: ContextBlobRef): Promise<Buffer> {
    const bytes = await readFile(path);
    if (bytes.byteLength !== ref.length) throw new Error('context blob length mismatch');
    if (digest(bytes) !== ref.sha256) throw new Error('context blob hash mismatch');
    return Buffer.from(bytes);
  }

  private async syncDirectory(): Promise<void> {
    await this.#io.syncDirectoryStrict(this.#directory);
  }

  private async cleanupTemporaryFiles(): Promise<void> {
    const names = await readdir(this.#directory);
    const temporaryNames = names.filter((name) => /^\.[0-9a-f]{64}\..+\.tmp$/.test(name));
    for (const name of temporaryNames) {
      const temporaryPath = join(this.#directory, name);
      const leasePath = `${temporaryPath}.lease.sqlite`;
      const lease = tryAcquireSqliteLease(leasePath);
      if (lease === null) continue;
      try {
        await rm(temporaryPath, { force: true });
      } finally {
        lease.release();
        await removeLeaseFiles(leasePath);
      }
    }
    const remaining = await readdir(this.#directory);
    for (const name of remaining.filter((entry) => entry.endsWith('.tmp.lease.sqlite'))) {
      const leasePath = join(this.#directory, name);
      const temporaryPath = leasePath.slice(0, -'.lease.sqlite'.length);
      if (remaining.includes(temporaryPath.slice(this.#directory.length + 1))) continue;
      const lease = tryAcquireSqliteLease(leasePath);
      if (lease === null) continue;
      lease.release();
      await removeLeaseFiles(leasePath);
    }
  }
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertRef(ref: ContextBlobRef): void {
  if (typeof ref !== 'object' || ref === null) throw new Error('context blob ref must be an object');
  const keys = Object.keys(ref);
  if (keys.length !== 2 || !keys.includes('sha256') || !keys.includes('length')) {
    throw new Error('context blob ref has unknown or missing keys');
  }
  if (!/^[0-9a-f]{64}$/.test(ref.sha256)) throw new Error('context blob SHA-256 is invalid');
  if (!Number.isSafeInteger(ref.length) || ref.length < 0) {
    throw new Error('context blob length is invalid');
  }
}

function builtInCredentialGuard(bytes: Uint8Array): boolean {
  const text = Buffer.from(bytes).toString('utf8');
  if (/(?:["']?(?:authorization|api[_-]?key|password|secret|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key)["']?\s*[=:]\s*\S+)/i.test(text)) {
    return false;
  }
  try {
    return !containsCredentialKey(JSON.parse(text));
  } catch {
    return true;
  }
}

const credentialKeys = new Set([
  'authorization',
  'apikey',
  'password',
  'secret',
  'accesstoken',
  'refreshtoken',
  'clientsecret',
  'privatekey',
]);

function containsCredentialKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsCredentialKey);
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value as Record<string, unknown>).some(([key, nested]) => (
    credentialKeys.has(key.toLowerCase().replace(/[-_]/g, '')) || containsCredentialKey(nested)
  ));
}

export function createNodeBlobStoreIo(options: NodeDirectoryDurabilityOptions = {}): BlobStoreIo {
  return {
    mkdir: async (path) => { await mkdir(path); },
    inspectDirectory: inspectNodeDirectory,
    syncDirectoryStrict: async (directory) => {
      if ((options.platform ?? process.platform) === 'win32') {
        await directorySyncFor(options)(directory);
        return;
      }
      const handle = await open(directory, fsConstants.O_RDONLY);
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
  };
}

interface SqliteLease {
  release(): void;
}

const nodeRequire = createRequire(import.meta.url);

function acquireSqliteLease(path: string): SqliteLease {
  const lease = tryAcquireSqliteLease(path);
  if (lease === null) throw new Error(`context blob temporary lease is already held: ${path}`);
  return lease;
}

function tryAcquireSqliteLease(path: string): SqliteLease | null {
  const { DatabaseSync } = nodeRequire('node:sqlite') as typeof import('node:sqlite');
  const database = new DatabaseSync(path, { timeout: 0 });
  try {
    database.exec('PRAGMA journal_mode=DELETE; PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;');
  } catch (error) {
    database.close();
    if ((error as Error).message.includes('database is locked')) return null;
    throw error;
  }
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      try {
        database.exec('ROLLBACK;');
      } finally {
        database.close();
      }
    },
  };
}

async function removeLeaseFiles(path: string): Promise<void> {
  await Promise.all([
    rm(path, { force: true }),
    rm(`${path}-journal`, { force: true }),
    rm(`${path}-wal`, { force: true }),
    rm(`${path}-shm`, { force: true }),
  ]);
}
