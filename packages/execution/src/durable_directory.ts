import { lstat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface DurableDirectoryIo {
  mkdir(path: string): Promise<void>;
  inspectDirectory(path: string): Promise<void>;
  syncDirectory(path: string): Promise<void>;
}

/**
 * Validate the explicit root, then verify and parent-flush every descendant
 * component in order, whether it was created here or already existed.
 */
export async function ensureDurableDirectory(
  rootInput: string,
  pathInput: string,
  io: DurableDirectoryIo,
): Promise<void> {
  const root = resolve(rootInput);
  const path = resolve(pathInput);
  const relativePath = relative(root, path);
  if (isAbsolute(relativePath) || relativePath.split(sep).includes('..')) {
    throw new Error('durable directory path must be within its durability root');
  }

  await io.inspectDirectory(root);
  let current = root;
  for (const component of relativePath.split(sep).filter((value) => value.length > 0)) {
    current = join(current, component);
    await ensureComponent(current, io);
  }
}

export async function inspectNodeDirectory(path: string): Promise<void> {
  const entry = await lstat(path);
  if (entry.isSymbolicLink()) throw new Error('durable directory must not be a symbolic link');
  if (!entry.isDirectory()) throw new Error('durable directory path is not a directory');
}

async function ensureComponent(path: string, io: DurableDirectoryIo): Promise<void> {
  const parent = dirname(path);
  try {
    await io.mkdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await io.inspectDirectory(path);
  await io.syncDirectory(parent);
}
