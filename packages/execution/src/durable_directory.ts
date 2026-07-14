import { dirname, resolve } from 'node:path';

export interface DurableDirectoryIo {
  mkdir(path: string): Promise<void>;
  syncDirectory(path: string): Promise<void>;
}

/**
 * Create a directory hierarchy one component at a time. Each component is made
 * durable in its parent before a child can be created beneath it.
 */
export async function ensureDurableDirectory(pathInput: string, io: DurableDirectoryIo): Promise<void> {
  await ensure(pathInput, io);
}

async function ensure(pathInput: string, io: DurableDirectoryIo): Promise<boolean> {
  const path = resolve(pathInput);
  const parent = dirname(path);
  if (parent === path) return false;
  await ensure(parent, io);
  let created = false;
  try {
    await io.mkdir(path);
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  if (created) await io.syncDirectory(parent);
  return created;
}
