import { describe, expect, it } from 'vitest';

import { ExecutionKernel } from '../src/kernel.js';
import { EXTERNAL, READ, ScriptedPort, TELEMETRY, call, fixture } from './kernel_test_support.js';

describe('ExecutionKernel cursor recovery', () => {
  it('re-executes a dispatched readonly call with the same call ID and a higher attempt', async () => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer as never,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'process terminated', safe_to_retry: false };
    const driver = new ExecutionKernel({
      journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
      control_handle: context.control, recovery_handle: context.recovery,
      terminal_handle: context.terminal, turn_handle: context.turn,
      blocker_handle: context.blocker, progress_tracker: context.progress,
      completion_gate: context.gate, create_id: context.next,
      now: () => '2026-07-14T00:00:00.000Z',
      limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 },
    });
    await driver.execute_admission(context.admission_id, first);

    const recovered = new ScriptedPort({ declaration: READ, committer: context.committer as never, generated: [] });
    await driver.reconcile({ version: 1, run_id: context.journal.state.objectives['objective-1']!.active_run_id!, request_id: 'recover-1' }, recovered);

    expect(recovered.calls).toContain('execute:call-1');
    expect(context.journal.state.kernel_calls_by_call_id['call-1']?.attempt).toBe(2);
  });

  it('never re-executes dispatched external work and uses status reconciliation', async () => {
    const context = await fixture(EXTERNAL);
    const first = new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer as never,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'lost response', safe_to_retry: false };
    const driver = new ExecutionKernel({
      journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
      control_handle: context.control, recovery_handle: context.recovery,
      terminal_handle: context.terminal, turn_handle: context.turn,
      blocker_handle: context.blocker, progress_tracker: context.progress,
      completion_gate: context.gate, create_id: context.next,
      now: () => '2026-07-14T00:00:00.000Z',
      limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 },
    });
    await driver.execute_admission(context.admission_id, first);

    const recovered = new ScriptedPort({ declaration: EXTERNAL, committer: context.committer as never, generated: [] });
    await driver.reconcile({ version: 1, run_id: context.journal.state.objectives['objective-1']!.active_run_id!, request_id: 'recover-1' }, recovered);

    expect(recovered.calls).toContain('reconcile:call-1');
    expect(recovered.calls).not.toContain('execute:call-1');
  });

  it('commits a missing observation without invoking a receipted command again', async () => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.commit_observation = async () => { throw new Error('process terminated before observation'); };
    const driver = makeKernel(context);
    await expect(driver.execute_admission(context.admission_id, first)).rejects.toThrow('process terminated');
    expect(context.journal.state.command_receipts_by_call_id['call-1']).toBeDefined();
    expect(context.journal.state.observation_receipts_by_call_id['call-1']).toBeUndefined();

    const recovered = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [] });
    await driver.reconcile({
      version: 1, run_id: Object.values(context.journal.state.runs)[0]!.run_id, request_id: 'recover-observation',
    }, recovered);

    expect(recovered.calls).toEqual(['observation:call-1']);
    expect(context.journal.state.observation_receipts_by_call_id['call-1']).toBeDefined();
  });

  it('commits an external reconciliation receipt without dispatching again', async () => {
    const context = await fixture(EXTERNAL);
    const first = new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'lost response', safe_to_retry: false };
    const driver = makeKernel(context);
    await driver.execute_admission(context.admission_id, first);
    const recovered = new ScriptedPort({ declaration: EXTERNAL, committer: context.committer, generated: [] });
    recovered.reconciliation = {
      kind: 'receipt', receipt: { kind: 'succeeded', call_id: 'call-1', result: { reconciled: true } },
    };

    await driver.reconcile({
      version: 1, run_id: Object.values(context.journal.state.runs)[0]!.run_id, request_id: 'recover-receipt',
    }, recovered);

    expect(recovered.calls).toEqual(['reconcile:call-1', 'receipt:call-1', 'observation:call-1']);
    expect(context.journal.state.command_receipts_by_call_id['call-1']).toBeDefined();
    expect(Object.values(context.journal.state.runs)[0]?.state).toBe('running');
  });
});

function makeKernel(context: Awaited<ReturnType<typeof fixture>>): ExecutionKernel {
  return new ExecutionKernel({
    journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
    control_handle: context.control, recovery_handle: context.recovery,
    terminal_handle: context.terminal, turn_handle: context.turn,
    blocker_handle: context.blocker, progress_tracker: context.progress,
    completion_gate: context.gate, create_id: context.next,
    now: () => '2026-07-14T00:00:00.000Z',
    limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 },
  });
}
