import { describe, expect, it } from 'vitest';

import { ensureDurableDirectory } from '../src/durable_directory.js';

describe('ensureDurableDirectory', () => {
  it('flushes each parent before creating and publishing its child', async () => {
    const calls: string[] = [];
    const existing = new Set(['C:\\']);
    await ensureDurableDirectory('C:\\', 'C:\\runtime\\instance\\contexts', {
      mkdir: async (path) => {
        calls.push(`mkdir:${path}`);
        if (existing.has(path)) {
          const error = Object.assign(new Error('exists'), { code: 'EEXIST' });
          throw error;
        }
        existing.add(path);
      },
      inspectDirectory: async (path) => {
        calls.push(`inspect:${path}`);
        if (!existing.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      syncDirectory: async (path) => { calls.push(`sync:${path}`); },
    });

    expect(calls).toEqual([
      'inspect:C:\\',
      'mkdir:C:\\runtime', 'inspect:C:\\runtime', 'sync:C:\\',
      'mkdir:C:\\runtime\\instance',
      'inspect:C:\\runtime\\instance', 'sync:C:\\runtime',
      'mkdir:C:\\runtime\\instance\\contexts', 'inspect:C:\\runtime\\instance\\contexts',
      'sync:C:\\runtime\\instance',
    ]);
  });

  it('retries the parent flush when mkdir previously succeeded but publication failed', async () => {
    const existing = new Set(['C:\\']);
    const calls: string[] = [];
    let fail = true;
    const io = {
      mkdir: async (path: string) => {
        calls.push(`mkdir:${path}`);
        if (existing.has(path)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        existing.add(path);
      },
      inspectDirectory: async (path: string) => {
        calls.push(`inspect:${path}`);
        if (!existing.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      syncDirectory: async (path: string) => {
        calls.push(`sync:${path}`);
        if (fail && path === 'C:\\') throw new Error('parent flush unavailable');
      },
    };
    await expect(ensureDurableDirectory('C:\\', 'C:\\runtime', io)).rejects.toThrow('parent flush unavailable');
    expect(existing.has('C:\\runtime')).toBe(true);
    fail = false;
    await expect(ensureDurableDirectory('C:\\', 'C:\\runtime', io)).resolves.toBeUndefined();
    expect(calls).toEqual([
      'inspect:C:\\', 'mkdir:C:\\runtime', 'inspect:C:\\runtime', 'sync:C:\\',
      'inspect:C:\\', 'mkdir:C:\\runtime', 'inspect:C:\\runtime', 'sync:C:\\',
    ]);
  });

  it('reflushes a created ancestor before touching its child on retry', async () => {
    const existing = new Set(['C:\\']);
    const calls: string[] = [];
    let rootFlushAttempts = 0;
    const io = {
      mkdir: async (path: string) => {
        calls.push(`mkdir:${path}`);
        if (existing.has(path)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        existing.add(path);
      },
      inspectDirectory: async (path: string) => {
        calls.push(`inspect:${path}`);
        if (!existing.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      syncDirectory: async (path: string) => {
        calls.push(`sync:${path}`);
        if (path === 'C:\\' && rootFlushAttempts++ === 0) {
          throw new Error('root flush unavailable');
        }
      },
    };

    await expect(ensureDurableDirectory('C:\\', 'C:\\runtime\\instance', io))
      .rejects.toThrow('root flush unavailable');
    expect(calls.some((call) => call.includes('C:\\runtime\\instance'))).toBe(false);

    const retryStart = calls.length;
    await expect(ensureDurableDirectory('C:\\', 'C:\\runtime\\instance', io)).resolves.toBeUndefined();
    const retryCalls = calls.slice(retryStart);
    expect(retryCalls.indexOf('sync:C:\\')).toBeGreaterThanOrEqual(0);
    expect(retryCalls.indexOf('sync:C:\\')).toBeLessThan(
      retryCalls.indexOf('mkdir:C:\\runtime\\instance'),
    );
  });

  it('requires each concurrent caller to flush an existing ancestor before touching its child', async () => {
    const existing = new Set(['C:\\']);
    const syncStarted = [deferred(), deferred(), deferred()];
    const allowSync = [deferred(), deferred(), deferred()];
    const syncPaths: string[] = [];
    const calls: string[] = [];
    const io = {
      mkdir: async (path: string) => {
        calls.push(`mkdir:${path}`);
        if (existing.has(path)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        existing.add(path);
      },
      inspectDirectory: async (path: string) => {
        calls.push(`inspect:${path}`);
        if (!existing.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      syncDirectory: async (path: string) => {
        const index = syncPaths.length;
        syncPaths.push(path);
        syncStarted[index]!.resolve();
        await allowSync[index]!.promise;
      },
    };

    const first = ensureDurableDirectory('C:\\', 'C:\\runtime\\instance', io);
    await syncStarted[0]!.promise;
    const second = ensureDurableDirectory('C:\\', 'C:\\runtime\\instance', io);
    await syncStarted[1]!.promise;

    expect(syncPaths).toEqual(['C:\\', 'C:\\']);
    expect(calls.some((call) => call.includes('C:\\runtime\\instance'))).toBe(false);

    allowSync[0]!.reject(new Error('first root flush failed'));
    await expect(first).rejects.toThrow('first root flush failed');
    allowSync[1]!.resolve();
    await syncStarted[2]!.promise;
    expect(syncPaths).toEqual(['C:\\', 'C:\\', 'C:\\runtime']);

    let secondReturned = false;
    void second.then(() => { secondReturned = true; });
    await Promise.resolve();
    expect(secondReturned).toBe(false);
    allowSync[2]!.resolve();
    await expect(second).resolves.toBeUndefined();
  });

  it('revalidates and republishes established ancestors before the exact directory', async () => {
    const calls: string[] = [];
    const existing = new Set(['C:\\', 'C:\\stable']);
    await ensureDurableDirectory('C:\\', 'C:\\stable\\runtime', {
      mkdir: async (path) => {
        calls.push(`mkdir:${path}`);
        if (existing.has(path)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        existing.add(path);
      },
      inspectDirectory: async (path) => {
        calls.push(`inspect:${path}`);
        if (!existing.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      syncDirectory: async (path) => { calls.push(`sync:${path}`); },
    });

    expect(calls).toEqual([
      'inspect:C:\\', 'mkdir:C:\\stable', 'inspect:C:\\stable', 'sync:C:\\',
      'mkdir:C:\\stable\\runtime', 'inspect:C:\\stable\\runtime', 'sync:C:\\stable',
    ]);
  });

  it('lets each concurrent caller return only after its own successful parent flush', async () => {
    const existing = new Set(['C:\\']);
    const syncStarted = [deferred(), deferred()];
    const allowSync = [deferred(), deferred()];
    let syncCount = 0;
    const io = {
      mkdir: async (path: string) => {
        if (existing.has(path)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        existing.add(path);
      },
      inspectDirectory: async (path: string) => {
        if (!existing.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      },
      syncDirectory: async () => {
        const index = syncCount++;
        syncStarted[index]!.resolve();
        await allowSync[index]!.promise;
      },
    };

    let firstReturned = false;
    const first = ensureDurableDirectory('C:\\', 'C:\\runtime', io).then(() => { firstReturned = true; });
    await syncStarted[0]!.promise;
    let secondReturned = false;
    const second = ensureDurableDirectory('C:\\', 'C:\\runtime', io).then(() => { secondReturned = true; });
    await syncStarted[1]!.promise;

    expect({ firstReturned, secondReturned, syncCount }).toEqual({
      firstReturned: false, secondReturned: false, syncCount: 2,
    });
    allowSync[1]!.resolve();
    await second;
    expect({ firstReturned, secondReturned }).toEqual({ firstReturned: false, secondReturned: true });
    allowSync[0]!.resolve();
    await first;
    expect(firstReturned).toBe(true);
  });

  it.each(['symlink', 'non-directory'])(
    'fails closed when an existing path component is a %s',
    async (entryType) => {
      await expect(ensureDurableDirectory('C:\\', 'C:\\runtime', {
        mkdir: async () => { throw Object.assign(new Error('exists'), { code: 'EEXIST' }); },
        inspectDirectory: async (path) => {
          if (path === 'C:\\runtime') throw new Error(`durable directory is a ${entryType}`);
        },
        syncDirectory: async () => { throw new Error('must not flush an invalid entry'); },
      })).rejects.toThrow(`durable directory is a ${entryType}`);
    },
  );

  it.each(['symlink', 'non-directory'])(
    'fails closed when the durability root is a %s',
    async (entryType) => {
      await expect(ensureDurableDirectory('C:\\trusted', 'C:\\trusted\\runtime', {
        mkdir: async () => { throw new Error('must not create below an invalid root'); },
        inspectDirectory: async (path) => {
          if (path === 'C:\\trusted') throw new Error(`durability root is a ${entryType}`);
        },
        syncDirectory: async () => { throw new Error('must not flush an invalid root'); },
      })).rejects.toThrow(`durability root is a ${entryType}`);
    },
  );

  it('rejects a target outside the explicit durability root without filesystem access', async () => {
    let accessed = false;
    await expect(ensureDurableDirectory('C:\\trusted', 'C:\\elsewhere', {
      mkdir: async () => { accessed = true; },
      inspectDirectory: async () => { accessed = true; },
      syncDirectory: async () => { accessed = true; },
    })).rejects.toThrow('within its durability root');
    expect(accessed).toBe(false);
  });

  it('verifies a filesystem root without trying to create or parent-flush it', async () => {
    const calls: string[] = [];
    await ensureDurableDirectory('C:\\', 'C:\\', {
      mkdir: async (path) => { calls.push(`mkdir:${path}`); },
      inspectDirectory: async (path) => { calls.push(`inspect:${path}`); },
      syncDirectory: async (path) => { calls.push(`sync:${path}`); },
    });
    expect(calls).toEqual(['inspect:C:\\']);
  });
});

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
