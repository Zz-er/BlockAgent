import { describe, expect, it } from 'vitest';

import { ExecutionKernel, type KernelFaultPoint } from '../src/kernel.js';
import { EXECUTION_FORMAT_VERSION } from '../src/model.js';
import { EXTERNAL, READ, ScriptedPort, TELEMETRY, call, fixture } from './kernel_test_support.js';

describe('ExecutionKernel fail-stop faults', () => {
  it('does not dispatch when durable authorization commit fails', async () => {
    const context = await fixture(READ);
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer as never,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    const driver = new ExecutionKernel({
      journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
      control_handle: context.control, recovery_handle: context.recovery,
      terminal_handle: context.terminal, turn_handle: context.turn,
      blocker_handle: context.blocker, progress_tracker: context.progress,
      completion_gate: context.gate, create_id: context.next,
      now: () => '2026-07-14T00:00:00.000Z',
      limits: { max_turns: 3, max_commands: 3, deadline_ms: 60_000 },
      fault_hook: (point: string) => {
        if (point === 'after_authorization_before_sync') throw new Error('simulated journal failure');
      },
    });

    await expect(driver.execute_admission(context.admission_id, port)).rejects.toThrow('simulated journal failure');
    expect(port.calls).not.toContain('execute:call-1');
    expect(Object.values(context.journal.state.runs).some((run) => run.state !== 'running')).toBe(false);
  });

  it('rejects Task 8 events on the generic append lane', async () => {
    const context = await fixture(READ);

    await expect(context.journal.appendEvent({
      format_version: EXECUTION_FORMAT_VERSION,
      journal_id: 'journal-1', seq: context.journal.state.seq + 1,
      event_id: 'forged-event', aggregate_id: 'objective-1', causation_id: 'run-forged',
      payload: { type: 'turn.started', turn: {
        version: 1, objective_id: 'objective-1', run_id: 'run-forged', turn_id: 'turn-forged',
        turn_index: 1, state: 'started', authority_fingerprint_sha256: '0'.repeat(64),
        journal_seq: context.journal.state.seq + 1,
      } },
      previous_hash: context.journal.state.hash,
    })).rejects.toThrow('authoritative append capability');

    await expect(context.journal.appendEvent({
      format_version: EXECUTION_FORMAT_VERSION,
      journal_id: 'journal-1', seq: context.journal.state.seq + 1,
      event_id: 'forged-delivery', aggregate_id: 'objective-1', causation_id: 'run-forged',
      payload: { type: 'delivery.forged', delivery: {} },
      previous_hash: context.journal.state.hash,
    } as never)).rejects.toThrow('authoritative append capability');
  });

  it('regenerates the same turn when the provider returned before outcome durability', async () => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    await expect(makeKernel(context, failOnce('after_provider_outcome_before_sync'), 1)
      .execute_admission(context.admission_id, first)).rejects.toThrow('simulated crash');
    expect(Object.values(context.journal.state.kernel_turns_by_turn_id)[0]?.state).toBe('started');

    const recovered = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    await makeKernel(context, undefined, 1).execute_admission(context.admission_id, recovered);
    expect(recovered.calls).toContain('execute:call-1');
  });

  it('never resends external work after command send but before receipt durability', async () => {
    const context = await fixture(EXTERNAL);
    const first = new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    await expect(makeKernel(context, failOnce('after_command_send'), 1)
      .execute_admission(context.admission_id, first)).rejects.toThrow('simulated crash');

    const recovered = new ScriptedPort({ declaration: EXTERNAL, committer: context.committer, generated: [] });
    const result = await makeKernel(context, undefined, 1).execute_admission(context.admission_id, recovered);
    expect(result.stop_reason).toBe('command_uncertain');
    expect(recovered.calls).not.toContain('execute:call-1');
  });

  it('commits only observation after a crash following receipt durability', async () => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    await expect(makeKernel(context, failOnce('after_journal_sync:command.receipt_committed'), 1)
      .execute_admission(context.admission_id, first)).rejects.toThrow('simulated crash');
    expect(context.journal.state.command_receipts_by_call_id['call-1']).toBeDefined();
    expect(context.journal.state.observation_receipts_by_call_id['call-1']).toBeUndefined();

    const recovered = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [] });
    await makeKernel(context, undefined, 1).execute_admission(context.admission_id, recovered);
    expect(recovered.calls).toEqual(['observation:call-1']);
  });

  it('does not repeat receipt or command after a crash following observation durability', async () => {
    const context = await fixture(READ);
    const first = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    await expect(makeKernel(context, failOnce('after_journal_sync:observation.receipt_committed'), 1)
      .execute_admission(context.admission_id, first)).rejects.toThrow('simulated crash');

    const recovered = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [] });
    await makeKernel(context, undefined, 1).execute_admission(context.admission_id, recovered);
    expect(recovered.calls).toEqual([]);
  });

  it('poisons the current Kernel after an authorization journal write failure and a new Kernel recovers', async () => {
    let fail = true;
    const context = await fixture(READ, {
      persist_event: async (event) => {
        if (event.payload.type === 'command.authorized' && fail) {
          fail = false;
          throw new Error('simulated authorization journal write failure');
        }
      },
    });
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    const failed = makeKernel(context, undefined, 1);
    await expect(failed.execute_admission(context.admission_id, port))
      .rejects.toThrow('simulated authorization journal write failure');
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    await expect(failed.pause({
      version: 1, run_id: runId, request_id: 'pause-poisoned', reason: 'must fail stop',
    })).rejects.toThrow('simulated authorization journal write failure');

    const recovered = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [] });
    await makeKernel(context, undefined, 1).execute_admission(context.admission_id, recovered);
    expect(recovered.calls).toContain('execute:call-1');
  });

  it('recovers a durable cancel intent when terminal publication faults before its write', async () => {
    const context = await fixture(READ);
    const gate = deferred();
    const started = deferred();
    const port = new ScriptedPort({
      declaration: READ, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    port.generation_gate = gate.promise;
    port.on_generation_started = started.resolve;
    const failed = makeKernel(context, failOnce('before_journal_write:run.terminal'));
    const execution = failed.execute_admission(context.admission_id, port);
    await started.promise;
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    await expect(failed.cancel({
      version: 1, run_id: runId, request_id: 'cancel-terminal-fault', reason: 'cancel',
    })).rejects.toThrow('simulated crash');
    gate.resolve();
    await expect(execution).rejects.toThrow('simulated crash');
    expect(context.journal.state.runs[runId]?.termination_intent?.action).toBe('cancel');
    expect(context.journal.events.some((event) => event.payload.type === 'run.terminal')).toBe(false);

    const recovered = new ScriptedPort({ declaration: READ, committer: context.committer, generated: [] });
    const result = await makeKernel(context).execute_admission(context.admission_id, recovered);
    expect(result.stop_reason).toBe('cancelled');
    expect(recovered.calls).not.toContain('execute:call-1');
  });

  it('replays an idempotent reconcile request to finish its durable termination intent', async () => {
    const context = await fixture(EXTERNAL);
    const first = new ScriptedPort({
      declaration: EXTERNAL, committer: context.committer,
      generated: [{ kind: 'calls', turn_id: 'ignored', calls: [call()], telemetry: TELEMETRY }],
    });
    first.invocation = { kind: 'uncertain', reason: 'lost response', safe_to_retry: false };
    const initial = makeKernel(context);
    await initial.execute_admission(context.admission_id, first);
    const runId = Object.values(context.journal.state.runs)[0]!.run_id;
    await initial.cancel({ version: 1, run_id: runId, request_id: 'cancel-before-reconcile', reason: 'cancel' });
    const receiptPort = new ScriptedPort({ declaration: EXTERNAL, committer: context.committer, generated: [] });
    receiptPort.reconciliation = {
      kind: 'receipt', receipt: { kind: 'succeeded', call_id: 'call-1', result: { reconciled: true } },
    };
    await expect(makeKernel(context, failOnce('before_journal_write:run.terminal')).reconcile({
      version: 1, run_id: runId, request_id: 'same-reconcile-request',
    }, receiptPort)).rejects.toThrow('simulated crash');
    expect(context.journal.state.kernel_controls_by_request_id['same-reconcile-request']).toBeDefined();

    await makeKernel(context).reconcile({
      version: 1, run_id: runId, request_id: 'same-reconcile-request',
    }, new ScriptedPort({ declaration: EXTERNAL, committer: context.committer, generated: [] }));

    expect(context.journal.state.runs[runId]?.state).toBe('cancelled');
    expect(context.journal.events.filter((event) => event.payload.type === 'kernel.control_committed'
      && (event.payload as { control?: { request_id?: string } }).control?.request_id === 'same-reconcile-request'))
      .toHaveLength(1);
  });
});

function makeKernel(
  context: Awaited<ReturnType<typeof fixture>>,
  fault_hook?: (point: KernelFaultPoint) => void | Promise<void>,
  max_turns = 3,
): ExecutionKernel {
  return new ExecutionKernel({
    journal: context.journal, outcome_handle: context.outcome, command_handle: context.command,
    control_handle: context.control, recovery_handle: context.recovery,
    terminal_handle: context.terminal, turn_handle: context.turn,
    blocker_handle: context.blocker, progress_tracker: context.progress,
    completion_gate: context.gate, create_id: context.next,
    now: () => '2026-07-14T00:00:00.000Z',
    limits: { max_turns, max_commands: 3, deadline_ms: 60_000 },
    ...(fault_hook === undefined ? {} : { fault_hook }),
  });
}

function failOnce(expected: KernelFaultPoint): (point: KernelFaultPoint) => void {
  let fired = false;
  return (point) => {
    if (!fired && point === expected) {
      fired = true;
      throw new Error(`simulated crash at ${point}`);
    }
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
