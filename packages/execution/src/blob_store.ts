import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  link,
  mkdir,
  open,
  readFile,
  realpath,
  unlink,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import process from 'node:process';

export interface ContextBlobRef {
  sha256: string;
  length: number;
}

export interface ContextBlobStoreOptions {
  credentialGuard?: (bytes: Uint8Array) => boolean;
  beforePublish?: (temporaryPath: string, finalPath: string) => Promise<void>;
}

export class ContextBlobStore {
  readonly #directory: string;
  readonly #credentialGuard: (bytes: Uint8Array) => boolean;
  readonly #beforePublish:
    ((temporaryPath: string, finalPath: string) => Promise<void>) | undefined;

  private constructor(directory: string, options: ContextBlobStoreOptions) {
    this.#directory = directory;
    this.#credentialGuard = options.credentialGuard ?? defaultCredentialGuard;
    this.#beforePublish = options.beforePublish;
  }

  static async open(
    directoryInput: string,
    options: ContextBlobStoreOptions = {},
  ): Promise<ContextBlobStore> {
    const directory = resolve(directoryInput);
    await mkdir(directory, { recursive: true });
    return new ContextBlobStore(await realpath(directory), options);
  }

  async put(input: Uint8Array): Promise<ContextBlobRef> {
    const bytes = Buffer.from(input);
    if (!this.#credentialGuard(bytes)) {
      throw new Error('context blob rejected by credential policy');
    }
    const ref = { sha256: digest(bytes), length: bytes.byteLength };
    const finalPath = this.pathFor(ref.sha256);
    try {
      await this.verifyAtPath(finalPath, ref);
      return ref;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const temporaryPath = join(this.#directory, `.${ref.sha256}.${randomUUID()}.tmp`);
    const handle = await open(temporaryPath, 'wx');
    let published = false;
    try {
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
      await this.#beforePublish?.(temporaryPath, finalPath);
      try {
        await link(temporaryPath, finalPath);
        published = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      await unlink(temporaryPath);
      await syncDirectory(this.#directory);
      await this.verifyAtPath(finalPath, ref);
      return ref;
    } catch (error) {
      await handle.close().catch(() => undefined);
      await unlink(temporaryPath).catch(() => undefined);
      if (published) {
        // A published blob is immutable and valid even if directory sync reports failure.
        // The caller still receives the durability error and may retry by content hash.
      }
      throw error;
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

function defaultCredentialGuard(bytes: Uint8Array): boolean {
  const text = Buffer.from(bytes).toString('utf8');
  return !/(?:authorization\s*:\s*bearer\s+\S+|(?:api[_-]?key|password|secret)\s*[=:]\s*\S+)/i
    .test(text);
}

async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, fsConstants.O_RDONLY);
  try {
    try {
      await handle.sync();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EINVAL')) throw error;
    }
  } finally {
    await handle.close();
  }
}
