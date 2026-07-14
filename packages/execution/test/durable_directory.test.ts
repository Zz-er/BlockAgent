import { describe, expect, it } from 'vitest';

import { ensureDurableDirectory } from '../src/durable_directory.js';

describe('ensureDurableDirectory', () => {
  it('flushes each parent before creating and publishing its child', async () => {
    const calls: string[] = [];
    const existing = new Set(['C:\\']);
    await ensureDurableDirectory('C:\\runtime\\instance\\contexts', {
      mkdir: async (path) => {
        calls.push(`mkdir:${path}`);
        if (existing.has(path)) {
          const error = Object.assign(new Error('exists'), { code: 'EEXIST' });
          throw error;
        }
        existing.add(path);
      },
      syncDirectory: async (path) => { calls.push(`sync:${path}`); },
    });

    expect(calls).toEqual([
      'mkdir:C:\\runtime', 'sync:C:\\',
      'mkdir:C:\\runtime\\instance', 'sync:C:\\runtime',
      'mkdir:C:\\runtime\\instance\\contexts', 'sync:C:\\runtime\\instance',
    ]);
  });

  it('fails closed after a parent flush failure and can verify the partial directory on retry', async () => {
    const existing = new Set(['C:\\']);
    let fail = true;
    const io = {
      mkdir: async (path: string) => {
        if (existing.has(path)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
        existing.add(path);
      },
      syncDirectory: async (path: string) => {
        if (fail && path === 'C:\\') throw new Error('parent flush unavailable');
      },
    };
    await expect(ensureDurableDirectory('C:\\runtime\\instance', io)).rejects.toThrow('parent flush unavailable');
    expect(existing.has('C:\\runtime\\instance')).toBe(false);
    fail = false;
    await expect(ensureDurableDirectory('C:\\runtime\\instance', io)).resolves.toBeUndefined();
  });
});
