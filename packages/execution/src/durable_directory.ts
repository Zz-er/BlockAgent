import { lstat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export interface DurableDirectoryIo {
  mkdir(path: string): Promise<void>;
  inspectDirectory(path: string): Promise<void>;
  syncDirectory(path: string): Promise<void>;
}

/**
 * Validate established ancestors, publish missing ancestors one component at a
 * time, and always verify and parent-flush the exact requested directory.
 */
export async function ensureDurableDirectory(pathInput: string, io: DurableDirectoryIo): Promise<void> {
  await ensure(pathInput, io, true);
}

export async function inspectNodeDirectory(path: string): Promise<void> {
  const entry = await lstat(path);
  if (entry.isSymbolicLink()) throw new Error('durable directory must not be a symbolic link');
  if (!entry.isDirectory()) throw new Error('durable directory path is not a directory');
}

async function ensure(
  pathInput: string,
  io: DurableDirectoryIo,
  publishExisting: boolean,
): Promise<void> {
  const path = resolve(pathInput);
  const parent = dirname(path);
  if (parent === path) {
    await io.inspectDirectory(path);
    return;
  }
  await ensure(parent, io, false);
  if (!publishExisting) {
    try {
      await io.inspectDirectory(path);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  try {
    await io.mkdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await io.inspectDirectory(path);
  await io.syncDirectory(parent);
}
