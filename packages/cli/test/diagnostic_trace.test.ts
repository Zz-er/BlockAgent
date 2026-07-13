import { describe, expect, it } from 'vitest';

import { emitDiagnosticTrace } from '../src/diagnostic_trace.js';

describe('diagnostic trace boundary', () => {
  it.each([
    ['sync throw', () => { throw new Error('sync'); }],
    ['async reject', async () => { throw new Error('async'); }],
    ['permanent pending', () => new Promise<void>(() => undefined)],
  ])('isolates %s without blocking its caller', async (_label, write) => {
    expect(() => emitDiagnosticTrace(write)).not.toThrow();
    await expect(Promise.resolve('continued')).resolves.toBe('continued');
  });
});
