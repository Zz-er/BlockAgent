import { fork } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))));

async function root() {
  const value = await mkdtemp(join(tmpdir(), 'blockagent-kernel-child-'));
  roots.push(value);
  return value;
}
function child(rootPath: string, command: 'run' | 'recover', scenario: string) {
  return fork(new URL('./kernel_child.ts', import.meta.url), [rootPath, command, scenario], {
    execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
}
async function message<T>(process: ReturnType<typeof child>, expected: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    process.once('error', reject);
    process.on('message', (value) => {
      if ((value as { phase?: string }).phase === expected) resolve(value as T);
    });
  });
}
async function kill(process: ReturnType<typeof child>) {
  process.kill('SIGKILL');
  await new Promise<void>((resolve) => process.once('exit', () => resolve()));
}
async function crashAndRecover(scenario: string, barrier: string) {
  const path = await root();
  const writer = child(path, 'run', scenario);
  await message(writer, barrier);
  await kill(writer);
  const recovery = child(path, 'recover', scenario);
  const recovered = await message<{
    calls: string[]; markers: string[]; event_types: string[];
    run_state?: string; objective_state?: string;
  }>(recovery, 'recovered');
  await new Promise<void>((resolve) => recovery.once('exit', () => resolve()));
  return recovered;
}

describe('ExecutionKernel real child-process crash recovery', () => {
  it('regenerates the same turn when killed after generation but before outcome sync', async () => {
    const recovered = await crashAndRecover('generation-outcome', 'after_provider_outcome_before_sync');
    expect(recovered.markers.filter((line) => line === 'generate')).toHaveLength(2);
    expect(recovered.event_types.filter((type) => type === 'turn.outcome_committed')).toHaveLength(1);
  });

  it('recovers a durable deadline after a kill at the generation timeout barrier', async () => {
    const recovered = await crashAndRecover('generation-timeout', 'after_timeout_deadline_sync:generate');
    expect(recovered.event_types.filter((type) => type === 'kernel.control_committed')).toHaveLength(1);
    expect(recovered.run_state).toBe('failed');
    expect(recovered.objective_state).toBe('failed');
  });

  it('never sends external work when killed at the final epoch pre-send fence', async () => {
    const recovered = await crashAndRecover('epoch-pre-send', 'before_command_send');
    expect(recovered.markers.filter((line) => line.startsWith('execute:'))).toHaveLength(0);
    expect(recovered.markers.filter((line) => line.startsWith('reconcile:'))).toHaveLength(1);
  });

  it('reconciles without resending when killed after an external send', async () => {
    const recovered = await crashAndRecover('external-send', 'after_command_send');
    expect(recovered.markers.filter((line) => line === 'execute:call-1')).toHaveLength(1);
    expect(recovered.markers.filter((line) => line === 'reconcile:call-1')).toHaveLength(1);
  });

  it.each([
    ['receipt', 'after_receipt_sync'],
    ['observation', 'after_observation_sync'],
  ] as const)('does not repeat an external effect after the %s durability barrier', async (scenario, barrier) => {
    const recovered = await crashAndRecover(scenario, barrier);
    expect(recovered.markers.filter((line) => line === 'execute:call-1')).toHaveLength(1);
    expect(recovered.markers.filter((line) => line === 'reconcile:call-1')).toHaveLength(0);
  });

  it('recovers an Objective terminal after a kill between Run and Objective terminal sync', async () => {
    const recovered = await crashAndRecover('terminal-half', 'terminal-run-synced');
    expect(recovered.event_types.filter((type) => type === 'run.terminal')).toHaveLength(1);
    expect(recovered.event_types.filter((type) => type === 'objective.terminal')).toHaveLength(1);
    expect(recovered.run_state).toBe('cancelled');
    expect(recovered.objective_state).toBe('cancelled');
  });
});
