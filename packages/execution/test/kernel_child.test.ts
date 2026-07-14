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
    const timer = setTimeout(() => reject(new Error(`child did not reach ${expected}`)), 20_000);
    const cleanup = () => {
      clearTimeout(timer);
      process.off('error', onError);
      process.off('exit', onExit);
      process.off('message', onMessage);
    };
    const onError = (error: Error) => { cleanup(); reject(error); };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`child exited with code ${code ?? 'signal'} before ${expected}`));
    };
    const onMessage = (value: unknown) => {
      if ((value as { phase?: string }).phase !== expected) return;
      cleanup();
      resolve(value as T);
    };
    process.once('error', onError);
    process.once('exit', onExit);
    process.on('message', onMessage);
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
    result: unknown; calls: string[]; markers: string[]; event_types: string[]; event_summaries: string[];
    run_state?: string; run_stop_reason?: string; objective_state?: string;
  }>(recovery, 'recovered');
  if (recovery.exitCode === null && recovery.signalCode === null) {
    await new Promise<void>((resolve) => recovery.once('exit', () => resolve()));
  }
  return recovered;
}

function expectOrdered(actual: readonly string[], expected: readonly string[]): void {
  let cursor = -1;
  for (const item of expected) {
    cursor = actual.indexOf(item, cursor + 1);
    expect(cursor, `${item} missing or out of order in ${actual.join(', ')}`).toBeGreaterThanOrEqual(0);
  }
}

const COMMAND_CURSOR_CRASH_MATRIX = [
  { boundary: 'second prepared call cursor', scenario: 'cursor-prepared-2', barrier: 'after_journal_sync:command.prepared', executeFirst: 1, reconcileFirst: 0, executeSecond: 1 },
  { boundary: 'authorization durability', scenario: 'cursor-authorized-1', barrier: 'after_journal_sync:command.authorized', executeFirst: 1, reconcileFirst: 0, executeSecond: 1 },
  { boundary: 'dispatch durability and local fence', scenario: 'cursor-dispatched-1', barrier: 'after_journal_sync:command.dispatched', executeFirst: 0, reconcileFirst: 1, executeSecond: 0 },
  { boundary: 'external commit window', scenario: 'cursor-external-1', barrier: 'after_external_commit', executeFirst: 1, reconcileFirst: 1, executeSecond: 0 },
  { boundary: 'command receipt durability', scenario: 'cursor-receipt-1', barrier: 'after_receipt_sync', executeFirst: 1, reconcileFirst: 0, executeSecond: 1 },
  { boundary: 'observation durability', scenario: 'cursor-observation-1', barrier: 'after_observation_sync', executeFirst: 1, reconcileFirst: 0, executeSecond: 1 },
] as const;

const DELIVERY_CRASH_MATRIX = [
  {
    boundary: 'prepared delivery cursor', scenario: 'delivery-prepared', barrier: 'after_journal_sync:delivery.prepared',
    delivers: 1, reconciles: 0, terminal: true,
  },
  {
    boundary: 'dispatched delivery local fence', scenario: 'delivery-dispatched', barrier: 'after_journal_sync:delivery.dispatched',
    delivers: 0, reconciles: 1, terminal: false,
  },
  {
    boundary: 'remote delivery commit', scenario: 'delivery-external', barrier: 'after_external_commit',
    delivers: 1, reconciles: 1, terminal: true,
  },
  {
    boundary: 'delivery receipt durability', scenario: 'delivery-receipt', barrier: 'after_journal_sync:delivery.receipt_committed',
    delivers: 1, reconciles: 0, terminal: true,
  },
  {
    boundary: 'delivery completion evidence durability', scenario: 'delivery-evidence', barrier: 'after_delivery_evidence_sync',
    delivers: 1, reconciles: 0, terminal: true,
  },
] as const;

describe('ExecutionKernel real child-process crash recovery', () => {
  it('uses a synced provider outcome after restart without regenerating it', async () => {
    const recovered = await crashAndRecover('outcome-durable', 'after_journal_sync:turn.outcome_committed');
    expect(recovered.markers.filter((line) => line === 'generate')).toHaveLength(1);
    expect(recovered.event_types.filter((type) => type === 'turn.outcome_committed')).toHaveLength(1);
  });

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

  it.each(COMMAND_CURSOR_CRASH_MATRIX)(
    'recovers the $boundary without duplicating either ordered external call',
    async ({ scenario, barrier, executeFirst, reconcileFirst, executeSecond }) => {
      const recovered = await crashAndRecover(scenario, barrier);
      expect(recovered.markers.filter((line) => line === 'execute:call-1')).toHaveLength(executeFirst);
      expect(recovered.markers.filter((line) => line === 'reconcile:call-1')).toHaveLength(reconcileFirst);
      expect(recovered.markers.filter((line) => line === 'execute:call-2'), JSON.stringify(recovered)).toHaveLength(executeSecond);
      expect(recovered.markers.filter((line) => line === 'reconcile:call-2')).toHaveLength(0);
      expectOrdered(recovered.event_summaries, [
        'turn.outcome_committed',
        'command.prepared:call-1',
        'command.authorized:call-1',
        'command.dispatched:call-1',
        ...(reconcileFirst === 0 ? [] : [
          'command.uncertain:call-1',
          'command.skipped:call-2',
          'command.reconcile_started:call-1',
        ]),
        'command.receipt_committed:call-1',
        'observation.receipt_committed:call-1',
        ...(executeSecond === 0 ? [] : [
          'command.prepared:call-2',
          'command.authorized:call-2',
          'command.dispatched:call-2',
          'command.receipt_committed:call-2',
          'observation.receipt_committed:call-2',
        ]),
      ]);
      expect(recovered.run_state).toBe('failed');
      expect(recovered.run_stop_reason).toBe('max_turns');
      expect(recovered.objective_state).toBe('accepted');
    },
  );

  it.each(DELIVERY_CRASH_MATRIX)(
    'recovers the $boundary without sending a final reply twice',
    async ({ scenario, barrier, delivers, reconciles, terminal }) => {
      const recovered = await crashAndRecover(scenario, barrier);
      expect(recovered.markers.filter((line) => line === 'deliver')).toHaveLength(delivers);
      expect(recovered.markers.filter((line) => line === 'delivery-reconcile')).toHaveLength(reconciles);
      if (terminal) expect(recovered.result, JSON.stringify(recovered)).not.toHaveProperty('error');
      expectOrdered(recovered.event_types, [
        'delivery.prepared',
        'delivery.authorized',
        'delivery.dispatched',
        ...(reconciles === 0 ? [] : ['delivery.reconcile_started']),
        ...(terminal ? [
          'delivery.receipt_committed',
          'completion.evidence_attested',
          'run.terminal',
          'objective.terminal',
        ] : []),
      ]);
      expect(recovered.event_types.filter((type) => type === 'delivery.receipt_committed')).toHaveLength(terminal ? 1 : 0);
      expect(recovered.event_types.filter((type) => type === 'completion.evidence_attested')).toHaveLength(terminal ? 1 : 0);
      expect(recovered.run_state).toBe(terminal ? 'completed' : 'awaiting_delivery');
      expect(recovered.objective_state).toBe(terminal ? 'completed' : 'running');
    },
  );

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
